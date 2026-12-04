import './src/lib/glitchtip/instrument.js'; // MUST stay first — GlitchTip/Sentry init (aperture-sm4el)
import { startOptionalFeeJob } from './server/jobs/provider-fees-startup.js';
import { registerProviderFeesJob, PROVIDER_FEES_QUEUE, INTER_FEES_QUEUE } from './server/jobs/provider-fees.pgboss.js';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { StrictMode } from 'react';
import {
  confirmarTransferenciaRepasse,
  executarTransferenciaRepasse,
  finalizarEstornoPixVerificado,
  REPASSE_CONFIRMAR_QUEUE,
  REPASSE_EXECUTAR_QUEUE,
  type RepasseConfirmarJobData,
  type RepasseExecutarJobData,
} from '../../src/index.js';
import { renderToString } from 'react-dom/server';
import { App, resolveRoute } from './pages/App.js';
import {
  buildServerDeps,
  ID_PLATAFORMA_EUNENEM,
  loadEnv,
} from './server/auth/setup.js';
import { installBlockedAuthHandlerGuard } from './server/blocked-auth-handler.js';
import { createLegacyBridgeHandler } from './server/legacy-bridge.js';
import {
  browserArtifactAssetUrl,
  clientRuntimeEnvScript,
  readBrowserArtifactRelease,
} from './server/client-runtime-env.js';
import { createLegacyGuestRedirectMiddleware } from './server/legacy-guest-redirect.js';
import {
  PIX_COBRANCA_RECONCILIATION_QUEUE,
  registerPixCobrancaReconciliationJob,
} from './server/jobs/pix-cobranca-reconciliation.pgboss.js';
import { LIFECYCLE_EMAIL_QUEUE, registerLifecycleEmailJob } from './server/jobs/lifecycle-email.pgboss.js';
import { createServerLifecycle, LifecycleAdmissionClosedError } from './server/lifecycle.js';
import { createLifecycleEmailPages } from './server/lifecycle-email-pages.js';
import { consumeRateLimit } from './server/trpc/rate-limit.js';
import { EmailFeedbackPostgres } from '../../src/adapters/email/email-feedback.postgres.js';
import { createPainelAccessMiddleware } from './server/painel-access.js';
import {
  createRequestObservabilityMiddleware,
  reportTrpcInternalFailure,
  reportCheckoutFailure,
  REQUEST_ID_HEADER,
} from './server/request-observability.js';
import { appRouter } from './server/trpc/router.js';
import { resolverUsuarioAutenticadoOuNull } from './server/trpc/session-resolver.js';
import { TRPCError } from '@trpc/server';
import { seoHead, WEB_MANIFEST, type PublicListSeoProfile } from './server/seo.js';
import { createSeoDiscoveryRoutes } from './server/seo-discovery.js';
import { createStripeWebhookHandler } from './server/webhooks/stripe-webhook.js';
import { mountInterPixWebhookRoutesWhenBound } from './server/webhooks/inter-pix-webhook.js';
import { captureGlitchTipRequestFailure } from './src/lib/glitchtip/instrument.js';

const PORT = Number(process.env.PORT ?? 3001);
// Read the small build-generated metadata once. The multi-megabyte assets are
// hashed during `pnpm build`, never on an SSR request.
const browserArtifactRelease = readBrowserArtifactRelease();
const browserStylesUrl = browserArtifactAssetUrl(
  '/public/styles.css',
  browserArtifactRelease,
);
const browserClientUrl = browserArtifactAssetUrl(
  '/public/client.js',
  browserArtifactRelease,
);

// Boot-time gate (aperture-ht7sq) — fail fast if BETTER_AUTH_SECRET,
// BETTER_AUTH_URL, TRUSTED_ORIGINS, or DATABASE_URL is missing /
// malformed. Throwing here surfaces a readable error in the process
// log instead of a cryptic auth failure on the first request.
const env = loadEnv();
const deps = buildServerDeps(env);
const lifecycle = createServerLifecycle({
  boss: deps.boss,
  queues: [PROVIDER_FEES_QUEUE, INTER_FEES_QUEUE, LIFECYCLE_EMAIL_QUEUE, REPASSE_EXECUTAR_QUEUE, REPASSE_CONFIRMAR_QUEUE, PIX_COBRANCA_RECONCILIATION_QUEUE],
  log: (event) => console.log(`[lifecycle] ${event}`),
  exit: (code) => process.exit(code),
});
// Installed before the first asynchronous startup operation. Static imports
// and synchronous env/dependency construction still fail closed before HTTP.
lifecycle.installSignalHandlers();

// aperture-vvh2j — automated PIX repasse workers. Start the shared pg-boss
// instance, ensure both queues exist, and register the two workers BEFORE the
// HTTP server comes up. Wrapped so a boss failure logs clearly with full
// context instead of a bare unhandled rejection. pg-boss v12's work handler
// receives an ARRAY of jobs (`Job<Data>[]`); with `batchSize: 1` that array
// holds a single job, giving one-at-a-time processing on the executar queue.
try {
  await lifecycle.startupStep(() => deps.boss.start());
  await lifecycle.startupStep(() => deps.boss.createQueue(REPASSE_EXECUTAR_QUEUE));
  await lifecycle.startupStep(() => deps.boss.createQueue(REPASSE_CONFIRMAR_QUEUE));

  // Executar worker — concurrency 1 (batchSize: 1). Keep the existing
  // execution handler and provider/state-transition policy unchanged.
  await lifecycle.startupStep(() =>
    deps.boss.work<RepasseExecutarJobData>(REPASSE_EXECUTAR_QUEUE, { batchSize: 1 }, (jobs) =>
      lifecycle.runJob(async () => {
        for (const job of jobs) {
          await executarTransferenciaRepasse(deps, { idRepasse: job.data.idRepasse });
        }
      }),
    ),
  );

  // Confirmar worker — legacy queue drain only; provider polling is retired.
  await lifecycle.startupStep(() =>
    deps.boss.work<RepasseConfirmarJobData>(REPASSE_CONFIRMAR_QUEUE, (jobs) =>
      lifecycle.runJob(async () => {
        for (const job of jobs) {
          await confirmarTransferenciaRepasse(deps, {
            idRepasse: job.data.idRepasse,
            tentativaConfirmacao: job.data.tentativaConfirmacao,
          });
        }
      }),
    ),
  );

  // aperture-fpd0j — durable recovery for expired/missed Inter PIX
  // callbacks. Queue, worker, and singleton schedule are all registered
  // before HTTP starts; a registration failure fails boot loudly rather than
  // leaving payments permanently pending behind an apparently healthy API.
  // The production schema forbids this test-only disable flag. Playwright
  // boots three server compositions against one pg-boss database; only the
  // :3004 fake-Inter composition may own this worker, otherwise a Stripe
  // composition can claim the due row and hold its durable lease before the
  // correctly configured provider gets a turn.
  const pixReconciliationWorkerDisabled = env.E2E_DISABLE_PIX_RECONCILIATION_WORKER === '1';
  if (!pixReconciliationWorkerDisabled) {
    await lifecycle.startupStep(() =>
      registerPixCobrancaReconciliationJob(deps.boss, deps, lifecycle),
    );
  }

  // Dry-run is an explicit operator read, never a boot dependency.
  await startOptionalFeeJob('stripe', () => registerProviderFeesJob(deps.boss, deps.providerFeeSync, lifecycle), deps.observability.logger);
  await startOptionalFeeJob('inter', () => registerProviderFeesJob(deps.boss, deps.interFeeSync, lifecycle, INTER_FEES_QUEUE), deps.observability.logger);

  await lifecycle.startupStep(() => registerLifecycleEmailJob(deps.boss, deps.lifecycleEmail, lifecycle));

  console.log(
    pixReconciliationWorkerDisabled
      ? '✅ pg-boss workers registered (repasse; PIX cobranca reconciliation disabled for E2E)'
      : '✅ pg-boss workers registered (repasse + PIX cobranca reconciliation)',
  );
} catch (err) {
  if (err instanceof LifecycleAdmissionClosedError) {
    await lifecycle.shutdown();
  } else {
    console.error('❌ Failed to start pg-boss workers:', err);
    await lifecycle.failStartup();
  }
  // The production exit above is terminal; never continue boot if an injected
  // exit implementation returns (or the startup step was interrupted).
  throw err;
}
const app = new Hono();
// Earliest global admission gate: includes health, assets, webhooks, API and
// SSR. Already-admitted requests finish; requests arriving after close may see
// connection refusal rather than HTTP503. Neither is a readiness verdict.
app.use('*', lifecycle.admissionMiddleware);

// Server-owned request correlation. This middleware never reads the body and
// therefore preserves the BetterAuth/Stripe raw-body ordering contract below.
// Nested ConsoleLogger calls inherit the ID through AsyncLocalStorage.
app.use(
  '*',
  createRequestObservabilityMiddleware({
    logger: deps.observability.logger,
    reportFailure: captureGlitchTipRequestFailure,
  }),
);

// CORS for the API surface (aperture-ht7sq). Explicit origin list — NO
// wildcards (T6 from recon §4). `credentials: true` is required for the
// session cookie to round-trip on cross-origin XHR (e.g. local-dev
// front-end on a different port hitting this server's /api/auth/*).
//
// CORS runs ONLY on /api/* — SSR catch-all serves first-party HTML where
// browser CORS doesn't apply.
const allowedOrigins = [env.BETTER_AUTH_URL, ...env.TRUSTED_ORIGINS.split(',').map((s) => s.trim())]
  .filter(Boolean);
app.use(
  '/api/*',
  cors({
    origin: (origin) => (allowedOrigins.includes(origin) ? origin : null),
    credentials: true,
    allowMethods: ['GET', 'POST', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization', 'Cookie'],
    exposeHeaders: ['Set-Cookie', REQUEST_ID_HEADER],
    maxAge: 600,
  }),
);

// Static assets — esbuild output (client.js), tailwind output (styles.css),
// and any files copied into public/ (logo.png, svgs, etc.).
app.use('/public/*', serveStatic({ root: './' }));

// aperture-cdwdt: real product images + lista pronta covers live under
// public/products/ and public/listas-prontas/. The catalog JSON (and the
// derived contribuicao.imagemUrl values) reference them at URL-root paths
// without the `/public/` prefix so the deployed CDN swap is one config
// change instead of a bundle rebuild. These two mounts serve the same
// on-disk files at the prefix-less URLs the client expects.
app.use('/products/*', serveStatic({ root: './public' }));
app.use('/listas-prontas/*', serveStatic({ root: './public' }));

// aperture-4nnys — browsers and crawlers request icons at the site root.
for (const icon of [
  '/favicon.ico',
  '/favicon.svg',
  '/favicon-48.png',
  '/favicon-96.png',
  '/favicon-192.png',
  '/apple-touch-icon.png',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
]) {
  app.get(icon, serveStatic({ root: './public' }));
}
app.route('/', createSeoDiscoveryRoutes(deps.db, env.BETTER_AUTH_URL));
app.get('/site.webmanifest', (c) =>
  c.body(JSON.stringify(WEB_MANIFEST), 200, { 'Content-Type': 'application/manifest+json' }),
);

// Readiness only: admission open after workers + listen, not DB/bank convergence.
app.get('/healthz', (c) => c.text('ok'));

// Deny-by-default auth guard (aperture-9tca0, supersedes ln3de denylist) —
// install BEFORE the `auth.handler` catch-all so it wins the route match and
// runs first. Blocks ALL /api/auth/* with byte-identical 410 Gone EXCEPT the
// reviewed allowlist (social OAuth, own-session read, display/health, and the
// tenant-scoped magic-link send/verify pair). Closes the cross-tenant escalation
// via /api/auth/update-user + the saga-bypass surface that the bq2c9
// adapter-casing fix activated. See server/blocked-auth-handler.ts.
installBlockedAuthHandlerGuard(app);

// BetterAuth handler mount (aperture-ht7sq) — MUST come before any
// body-consuming middleware (T4 anti-trap §8 #6). BetterAuth reads
// `c.req.raw.body` directly via the Fetch Request and bypasses Hono's
// body cache; if a middleware upstream calls `c.req.json()` or
// `c.req.parseBody()`, BetterAuth's stream is already drained.
//
// We DON'T install any body-parsing middleware globally, so the order
// here is safe. The CORS middleware above only reads headers + sets
// response headers — never reads the body.
//
// Only the reviewed allowlist reaches this catch-all; the deny-by-default guard
// above (aperture-9tca0) 410s every other /api/auth/* route before it gets here.
app.on(['POST', 'GET'], '/api/auth/*', (c) => deps.auth.handler(c.req.raw));

// tRPC handler (aperture-kungg + aperture-ht7sq) — routes under
// /api/trpc/* dispatched to procedures on `appRouter`. The fetch
// adapter passes the raw Request to BetterAuth via the AuthService
// in `deps`; same body-cache discipline (T4) applies to procedures
// that read cookies.
app.all('/api/trpc/*', (c) =>
  fetchRequestHandler({
    endpoint: '/api/trpc',
    req: c.req.raw,
    router: appRouter,
    createContext: ({ req, resHeaders }) => ({
      deps,
      headers: req.headers,
      resHeaders,
    }),
    onError: ({ error, path, input }) => {
      reportCheckoutFailure(c, {code: error.code, path, input});
      if (error.code === 'INTERNAL_SERVER_ERROR') {
        reportTrpcInternalFailure(c, { error, path: path ?? undefined });
      }
    },
  }),
);

// Stripe webhook (aperture-24n36) — signature-verified handler that
// dispatches verified events to finalizar* use-cases. MUST be mounted
// AFTER /api/auth/* + /api/trpc/* (those are body-cache sensitive too,
// see T4 anti-trap §8 #6) and BEFORE the SSR catch-all. The handler
// itself reads the raw body via c.req.text() — required so the bytes
// match the HMAC payload Stripe signed. See
// server/webhooks/stripe-webhook.ts for the full security rationale +
// the local `stripe listen` dev workflow.
app.post('/api/webhooks/stripe', createStripeWebhookHandler(deps));

// Banco Inter Pix webhook (aperture-711fd / B3 of 2j2j1). Inter does not
// sign callback payloads, so the mounted handler treats them only as routing
// hints and re-queries the authoritative cobrança API before changing state.
// Mount both the registered base URL and Inter's delivery-time `/pix` suffix.
// Reuse the adapter-binding predicate: complete credentials intentionally keep
// this recovery surface mounted after a rollback to Stripe so in-flight Inter
// charges are not stranded. Without the real adapter, the public route is
// absent rather than exposing work that cannot settle anything.
const interPixWebhookRoutesMounted = mountInterPixWebhookRoutesWhenBound(
  app,
  env,
  {
    ...deps,
    onInterPixRefundConfirmed: (confirmed) =>
      finalizarEstornoPixVerificado(
        {
          pagamentoRepository: deps.pagamentoRepository,
          pixCobrancaDevolucaoRepository: deps.pixCobrancaDevolucaoRepository,
          livroFinanceiroRepository: deps.livroFinanceiroRepository,
          clock: deps.clock,
        },
        confirmed,
      ),
  },
);

// Legacy bridge (aperture-as0v3) — authed silent login handoff into the 1.0
// system. The /campanhas 1.0 card hits this; it mints a single-use Clerk
// sign-in token for the caller's VERIFIED email and 302s to eunenem.com/ponte.
// Mounted alongside the other /api/* handlers (before the SSR catch-all). All
// security rationale (verified-email trust anchor, sk_live server-only, mint
// rate-limit, fail-open-to-fallback) lives in server/legacy-bridge.ts.
app.get('/api/legacy-bridge', createLegacyBridgeHandler(deps));

// aperture-tykv8 — token pages linked from the lifecycle emails (Avalie sua
// experiência, descadastrar, preferências). Before the legacy guest redirect
// and the SSR catch-all so their root paths are never treated as guest links.
// GET never writes; POSTs are same-origin and rate-limited per delivery/user.
app.route(
  '/',
  createLifecycleEmailPages({
    tokens: deps.lifecycleEmailTokens,
    preferences: deps.lifecycleEmailPreferences,
    feedback: new EmailFeedbackPostgres(deps.db),
    allowedOrigins,
    consumeRateLimit: async (key) =>
      (await consumeRateLimit(deps.db, { key, max: 20, windowMs: 10 * 60_000 })).allowed,
    resolveSessionUser: async (headers) => {
      const sessao = await resolverUsuarioAutenticadoOuNull(deps, headers);
      return sessao ? { userId: sessao.usuario.id, tenantId: sessao.usuario.idPlataforma } : null;
    },
  }),
);

// aperture-ij2g5 — owner-private painel access runs before the SSR catch-all.
// Cache policy is attached before every redirect/404/owner response, and denied
// requests never reach renderToString.
app.use(
  '/painel/*',
  createPainelAccessMiddleware({
    findOwnerAccountId: async (slug) =>
      (
        await deps.usuarioRepository.findUsuarioBySlug(
          ID_PLATAFORMA_EUNENEM,
          slug,
        )
      )?.idConta ?? null,
    resolveSessionAccountId: async (headers) =>
      (await resolverUsuarioAutenticadoOuNull(deps, headers))?.usuario.idConta ?? null,
    campaignBelongsToOwner: async (campaignId, ownerAccountId) => {
      const campaign = await deps.campanhaRepository.findById(campaignId as never);
      return Boolean(campaign?.idsAdministradores.includes(ownerAccountId));
    },
  }),
);

// Legacy guest links shared before Engine owned the public host. Explicit
// Engine/API/static routes above always win; the middleware only redirects
// eligible root guest identifiers and their /checkout deep link. It never
// proxies legacy HTML/assets and has no destination fallback when the
// configured legacy origin is absent, invalid, or points back at this host.
app.use('*', createLegacyGuestRedirectMiddleware(env.LEGACY_SITE_ORIGIN));

// "/" SSRs the marketing landing page via the catch-all below —
// resolveRoute maps the exact "/" pathname to { kind: 'landing' }.
//
// SSR catch-all: every other route renders the React app. Status is
// decided from the resolved route (200 for known pages, 404 for
// anything else) BEFORE renderToString so the response code is honest.
//
// aperture-khbow: /painel/[slug] is now syntactically permissive — any
// well-shaped slug parses to { kind: 'painel', slug }. Existence is
// resolved at SSR time via `findUsuarioBySlug(idPlataforma, slug)`.
// Unknown slug → flip status to 404 BEFORE renderToString so the response
// is honest (matches the rest of the catch-all's discipline).
app.get('*', async (c) => {
  const url = new URL(c.req.url);
  const route = resolveRoute(url.pathname);

  let status = route.kind === 'not-found' ? 404 : 200;
  let seoRoute = route;
  let profile: PublicListSeoProfile | undefined;
  if (route.kind === 'pagina') {
    // Reuse the public boundary (active owner + campaign ownership). Empty
    // headers deliberately keep this anonymous, even for a signed-in visitor.
    const caller = appRouter.createCaller({
      deps, headers: new Headers(), resHeaders: new Headers(),
    });
    try {
      const idCampanha = route.campanhaSlug
        ? (await caller.pagina.resolverCampanhaSlug({
            slug: route.slug, campanhaSlug: route.campanhaSlug,
          })).idCampanha
        : route.idCampanha;
      profile = await caller.perfil.getPerfilPublicoBySlug({ slug: route.slug, idCampanha });
    } catch (error) {
      if (error instanceof TRPCError && (error.code === 'NOT_FOUND' || error.code === 'BAD_REQUEST')) {
        status = 404;
        seoRoute = { kind: 'not-found' };
      } else {
        // A database outage is not a missing/private list: preserve the real
        // server error instead of caching a fabricated 404 or generic profile.
        throw error;
      }
    }
  }

  const ssrHtml = renderToString(
    <StrictMode>
      <App pathname={url.pathname} />
    </StrictMode>,
  );
  c.status(status as 200 | 404);
  return c.html(envelope(
    ssrHtml, url.pathname, seoHead(seoRoute, url.pathname, env.BETTER_AUTH_URL, profile),
  ));
});

// aperture-ga4gtm: GA4 measurement IDs are "G-XXXXXXXXXX", GTM container IDs
// are "GTM-XXXXXXX". Validated before interpolation into the HTML template
// (defense in depth — these come from trusted env vars, not user input, but
// a malformed value should fail closed rather than risk breaking out of the
// <script> tag).
const GA_ID_PATTERN = /^G-[A-Z0-9]+$/;
const GTM_ID_PATTERN = /^GTM-[A-Z0-9]+$/;

function googleAnalyticsSnippet(): string {
  const gaId = process.env.GOOGLE_ANALYTICS;
  if (!gaId || !GA_ID_PATTERN.test(gaId)) return '';
  return `
    <script async src="https://www.googletagmanager.com/gtag/js?id=${gaId}"></script>
    <script>
      window.dataLayer = window.dataLayer || [];
      function gtag(){dataLayer.push(arguments)}
      gtag('js', new Date());
      gtag('config', '${gaId}');
    </script>`;
}

function googleTagManagerHeadSnippet(): string {
  const gtmId = process.env.GOOGLE_TAG_MANAGER;
  if (!gtmId || !GTM_ID_PATTERN.test(gtmId)) return '';
  return `
    <script>(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':
      new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],
      j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src=
      'https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);
      })(window,document,'script','dataLayer','${gtmId}');</script>`;
}

function googleTagManagerBodySnippet(): string {
  const gtmId = process.env.GOOGLE_TAG_MANAGER;
  if (!gtmId || !GTM_ID_PATTERN.test(gtmId)) return '';
  return `
    <noscript><iframe src="https://www.googletagmanager.com/ns.html?id=${gtmId}"
      height="0" width="0" style="display:none;visibility:hidden"></iframe></noscript>`;
}

function envelope(ssrHtml: string, pathname: string, head: string): string {
  return `<!doctype html>
<html lang="pt-BR" class="h-full antialiased">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <!-- aperture-re96d (Vance): the landing LCP element is .hero-photo, whose
         image is a CSS background (url(/public/hero-bg.jpg)) — NOT discoverable
         in the initial document, so on slow-4G the browser only fetches it
         after CSS parse + layout, queued behind the JS bundle → LCP ~14s.
         Lighthouse lcp-discovery-insight flags exactly this (requestDiscoverable
         + priorityHinted both false). Preload it high-priority on the landing
         route ("/" only, per App.tsx) so the fetch starts immediately. Scoped
         to landing so other routes don't pull a 186KB image they never show. -->
    ${pathname === '/' ? '<link rel="preload" as="image" href="/public/hero-bg.jpg" fetchpriority="high" />' : ''}
    <!-- aperture-q1j2 (Vance): mark JS-active before paint so the landing
         .fade-up reveal only hides content when JS can reveal it. No-JS /
         pre-hydration keeps all content visible. -->
    <script>document.documentElement.classList.add('js')</script>
    <!-- aperture-pjd74: per-request runtime config for the client bundle.
         LEGACY_MIGRACAO_URL lets each environment point the 1.0 card at its
         own old-site host (iw-m4 staging → staging.eunenem.com; prod →
         default) WITHOUT a client rebuild. Serialized with < escaped so an
         operator-set value can never break out of this script tag. -->
    ${clientRuntimeEnvScript(process.env, browserArtifactRelease)}
    ${head}
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link href="https://fonts.googleapis.com/css2?family=Caveat:wght@500;600;700&family=DM+Mono:wght@400;500&family=DM+Sans:wght@400;500;600;700&family=Dancing+Script:wght@400;500;600;700&family=Handlee&family=Patrick+Hand&family=Shadows+Into+Light&display=swap" rel="stylesheet" />
    <style>
      :root {
        --font-patrick-hand: 'Patrick Hand', cursive;
        --font-caveat: 'Caveat', cursive;
        --font-dancing-script: 'Dancing Script', cursive;
        --font-shadows-into-light: 'Shadows Into Light', cursive;
        --font-handlee: 'Handlee', cursive;
        --font-dm-sans: 'DM Sans', system-ui, sans-serif;
      }
    </style>
    <link rel="stylesheet" href="${browserStylesUrl}" />${googleAnalyticsSnippet()}${googleTagManagerHeadSnippet()}
  </head>
  <body class="min-h-full flex flex-col bg-cream text-ink">${googleTagManagerBodySnippet()}
    <div id="root">${ssrHtml}</div>
    <script type="module" src="${browserClientUrl}"></script>
  </body>
</html>`;
}


const httpServer = serve({ fetch: app.fetch, port: PORT }, (info) => {
  if (!lifecycle.markReady()) return;
  console.log('');
  console.log('🌐 eunenem-server');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`✅ Listening on http://localhost:${info.port}`);
  console.log('');
  console.log('Routes:');
  console.log('  /                  → marketing landing page (SSR + hydration)');
  console.log('  /pagina/francisco           → contributor event page (SSR + hydration)');
  console.log('  /pagina/francisco/sucesso   → post-Stripe thank-you page (aperture-xh4jk)');
  console.log('  /painel/<slug>     → creator dashboard (SSR + hydration; aperture-khbow)');
  console.log('  /admin             → operator DDD-trace drill-down (aperture-rsidz.1; no auth in v1)');
  console.log('  /trpc-smoke        → tRPC smoke test (aperture-kungg)');
  console.log('  /api/trpc/*        → tRPC procedures (listFruits, auth.*)');
  console.log('  /api/auth/*        → BetterAuth handler (sign-in/sign-up/sign-out/...)');
  console.log('  /api/webhooks/stripe → Stripe webhook (sig-verified; aperture-24n36)');
  if (interPixWebhookRoutesMounted) {
    console.log(
      '  /api/webhooks/inter/pix → Inter Pix webhook (verify-by-requery; aperture-711fd)',
    );
    console.log(
      '  /api/webhooks/inter/pix/pix → Inter Pix delivery suffix (verify-by-requery; aperture-711fd)',
    );
  }
  console.log('  /healthz           → plain text health check');
  console.log('');
});

lifecycle.attachServer(httpServer);
