import { AdminTrafficReader } from '../admin-analytics-traffic.js';
import { InterFeeSync } from '../../../../src/use-cases/pagamentos/inter-fee-sync.js';
import { InterProcessingFeeReader } from '../../../../src/adapters/pagamentos/inter-processing-fee-reader.js';
import type { PixExtratoReader } from '../../../../src/adapters/pagamentos/pix-extrato-reader.js';
import { PixExtratoReaderInter } from '../../../../src/adapters/pagamentos/pix-extrato-reader.inter.js';
import { ProviderFeeSync } from '../../../../src/use-cases/pagamentos/provider-fee-sync.js';
import { StripeProcessingFeeReader } from '../../../../src/adapters/pagamentos/stripe-processing-fee-reader.js';
import { LifecycleEmailService } from '../../../../src/use-cases/email/lifecycle-email.js';
import { LifecycleEmailRepositoryPostgres } from '../../../../src/adapters/email/lifecycle-email.postgres.js';
import { LifecycleEmailPreferencesPostgres } from '../../../../src/adapters/email/lifecycle-email-preferences.postgres.js';
import type { CampanhaPrivacidadeRepository } from '../../../../src/adapters/arrecadacao/campanha-privacidade-repository.js';
import { CampanhaPrivacidadeRepositoryPostgres } from '../../../../src/adapters/arrecadacao/campanha-privacidade-repository.postgres.js';
import { createLifecycleEmailTokens, type LifecycleEmailTokens } from './lifecycle-email-tokens.js';
import { renderLifecycleEmail } from './lifecycle-email.js';
import { renderCampaignInviteEmail } from './campaign-invite-email.js';
import { CampanhaCompartilhamentoPostgres } from '../../../../src/adapters/arrecadacao/campanha-compartilhamento.postgres.js';
import { z } from 'zod';
import {
  AuthServiceBetterAuth,
  type AuthService,
  type Auth,
  type CampanhaRepository,
  CampanhaRepositoryPostgres,
  type CatalogoRepository,
  CatalogoRepositoryPostgres,
  type CatalogoAdminAudit,
  CatalogoAdminAuditPostgres,
  type ConviteRepository,
  ConviteRepositoryPostgres,
  type CheckoutSessionProvider,
  type CheckoutOperationRepository,
  CheckoutOperationRepositoryPostgres,
  type StripeRefundOperationRepository,
  StripeRefundOperationRepositoryPostgres,
  ConsoleLogger,
  type ContribuicaoRepository,
  ContribuicaoRepositoryPostgres,
  type CriarAuthConfig,
  createDatabase,
  criarAuth,
  type Database,
  ID_PLATAFORMA_EUNENEM,
  type EventoRepository,
  EventoRepositoryPostgres,
  type ListaDeConvidadosRepository,
  ListaDeConvidadosRepositoryPostgres,
  type LivroFinanceiroRepository,
  LivroFinanceiroRepositoryPostgres,
  type EmailMessage,
  type EmailTransport,
  EmailTransportNodemailer,
  EmailTransportNoop,
  type EmitirUrlUploadCampanhaInput,
  type EmitirUrlUploadCatalogoInput,
  type EmitirUrlUploadInput,
  type EmitirUrlUploadItemInput,
  type ObjectStorage,
  ObjectStorageMinio,
  type UrlUploadPresignada,
  type WebhookEventArchive,
  WebhookEventArchivePostgres,
  type Observability,
  type PagamentoEventPublisher,
  PagamentoEventPublisherMemory,
  type PagamentoProvider,
  type Pagamento,
  PagamentoProviderFake,
  PagamentoProviderStripe,
  type PagamentoRepository,
  PagamentoRepositoryPostgres,
  type CriarCobrancaInput,
  type CobrancaCriada,
  type ConsultarCobrancaResult,
  type ConsultarDevolucaoInput,
  type DevolucaoOutcome,
  type CobrancaPixProviderKind,
  type PixCobrancaProvider,
  type PixCobrancaDevolucaoRepository,
  PixCobrancaDevolucaoRepositoryPostgres,
  PixCobrancaProviderFake,
  PixCobrancaProviderInter,
  type SolicitarDevolucaoInput,
  type PerfilCampanhaRepository,
  PerfilCampanhaRepositoryPostgres,
  type PerfilCriadorRepository,
  PerfilCriadorRepositoryPostgres,
  type ResgatePendenteRepository,
  type ArrecadacaoRepositoryContext,
  type CampanhaMembrosRepository,
  CampanhaMembrosRepositoryPostgres,
  ResgatePendenteRepositoryPostgres,
  PlataformaRepositoryMemory,
  type PlataformaRepository,
  type ProvedorRegraTaxa,
  ProvedorRegraTaxaMemory,
  REGRAS_TAXA_SEED,
  type RecebedorRepository,
  RecebedorRepositoryPostgres,
  type RepasseJobEnqueuer,
  type TransferenciaProvider,
  TransferenciaProviderFake,
  TransferenciaProviderInter,
  UsuarioRepositoryPostgres,
  type UsuarioRepository,
} from '../../../../src/index.js';
import { PgBoss } from 'pg-boss';
import { renderMagicLinkEmail } from './magic-link-email.js';
import { renderPixPaymentReceiptEmail } from './pix-payment-receipt-email.js';
import { parseAdminAllowedEmails } from './admin-allowlist.js';
import { RepasseJobEnqueuerPgBoss } from '../jobs/repasse-enqueuer.pgboss.js';
import { noopTracer } from '../../../../src/observability/tracer.js';
import { getStripe } from '../../src/lib/stripe/stripe.js';
import { type NfseConfig, NfseEnvShape, parseNfseConfig } from '../nfse/config.js';
import type { FabricaClienteSefin } from '../nfse/emissao.js';
import { criarClienteSefin, HOSTS_SEFIN } from '../nfse/sefin-cliente.js';
import {
  type ServerAnalytics,
  ServerAnalyticsMixpanel,
  ServerAnalyticsNaoConfigurado,
} from '../analytics/server-analytics.js';
import {
  isIpLiteralHostname,
  isPrivateOrSpecialIpHostname,
} from '../lib/security/network-address.js';

/**
 * Engine-side dependencies wired for the eunenem-server (aperture-ht7sq +
 * aperture-xaha2 visitor checkout wiring).
 *
 * Constructed ONCE at boot — the same instances are reused across every
 * request via the tRPC `createContext` factory. tRPC procedures grab
 * what they need from the context object instead of standing up new
 * adapters per call.
 */
export type RevogarConvitesPendentesDoMembro = (
  input: { readonly idCampanha: string; readonly idConta: string; readonly idUsuarioAtor: string },
  context: Required<ArrecadacaoRepositoryContext>,
) => Promise<void>;

export interface ServerDeps {
  readonly lifecycleEmail?: LifecycleEmailService;
  readonly lifecycleEmailTokens?: LifecycleEmailTokens;
  readonly lifecycleEmailPreferences?: LifecycleEmailPreferencesPostgres;
  readonly lifecyclePaymentFinalized?: ((pagamento: Pagamento) => Promise<void>) | undefined;
  /** Owner alert when a guest's RSVP becomes "sim" (deduped per guest by the outbox). */
  readonly lifecyclePresenceConfirmed?:
    | ((idCampanha: string, idConvidado: string, nomeConvidado: string) => Promise<void>)
    | undefined;
  readonly db: Database;
  /** Optional only for isolated in-memory router fixtures. Production composition requires it. */
  readonly contextoCompartilhamentoOnboarding?: (usuarioId: string, idConta: string, plataformaId: string) => Promise<{ idsProprias: string[]; idCompartilhada: string | null }>;
  readonly consumirConvitesVerificados?: (usuarioId: string, plataformaId: string) => Promise<void>;
  readonly enviarConviteCampanha: (email: string) => Promise<void>;
  /**
   * aperture-bqvb5 — thank-you email to a gift giver (rendered by the router).
   * `null` when SMTP is not configured (outside the explicit E2E seam): the
   * send fails closed instead of "succeeding" through the no-op transport.
   */
  readonly enviarEmailAgradecimento: ((message: EmailMessage) => Promise<void>) | null;
  readonly auth: Auth;
  readonly authService: AuthService;
  readonly usuarioRepository: UsuarioRepository;
  /**
   * Global editable gift catalogue. Required production dependency: public
   * catalogue reads and admin mutations must never fall back to bundled JSON
   * after migration 045.
   */
  readonly catalogoRepository: CatalogoRepository;
  /**
   * Immutable catalogue-administration audit sink. Required in production:
   * every admin catalog mutation/presign appends requested + terminal events
   * to the Postgres-backed audit trail.
   */
  readonly catalogoAdminAudit: CatalogoAdminAudit;
  /**
   * PerfilCriador BC adapter (aperture-cdo69). Backs the `perfil.*` tRPC
   * procedures — authed read/write of the creator profile + the public
   * `getPerfilPublicoBySlug` projection. Postgres-backed (migration 026),
   * sharing the same Kysely instance as the other domain repos.
   */
  readonly perfilCriadorRepository: PerfilCriadorRepository;
  /**
   * PerfilCampanha BC adapter (aperture-aphk8, W1a). Backs the
   * `perfilCampanha.*` tRPC procedures — per-campanha profile read/write —
   * plus the perfil-router transitional shim (oldest-campanha baby-half) and
   * the public `getPerfilPublicoBySlug` projection. Postgres-backed
   * (migration 035), sharing the same Kysely instance as the other domain
   * repos.
   */
  readonly perfilCampanhaRepository: PerfilCampanhaRepository;
  /**
   * Resgate-pendente marker store (aperture-kj9el #4b), per-campanha. Backs
   * the `recebedor.marcarResgatePendente` mutation + `recebedor.getResgatePendente`
   * query. Postgres-backed (migration 038), sharing the same Kysely instance
   * as the other domain repos.
   */
  readonly resgatePendenteRepository: ResgatePendenteRepository;
  readonly plataformaRepository: PlataformaRepository;
  /**
   * Arrecadação adapters (aperture-d6atj). Needed by `contribuicao.*` tRPC
   * procedures + the eventual `pagina.*` SSR loader. Repository ports are
   * shared single instances built at boot — they hold no per-request state.
   */
  readonly campanhaRepository: CampanhaRepository;
  /**
   * Papéis + permissões por ação dos administradores de cada campanha
   * (aperture-1z18g). Lido por `assertCampaignPermission` em toda rota
   * que exige uma ação específica (recebedor, saque, presentes, membros).
   */
  readonly campanhaMembrosRepository: CampanhaMembrosRepository;
  /** "Exibir recados publicamente" por campanha (aperture-851nu). */
  readonly campanhaPrivacidadeRepository: CampanhaPrivacidadeRepository;
  /**
   * Hook called by `campanhaMembros.remover` INSIDE its transaction (campanha
   * row already locked FOR UPDATE, before the membership rows are deleted) so
   * the sharing flow revokes the removed member's pending invites atomically.
   * Wired by the compartilhamento composition; required in production.
   */
  readonly revogarConvitesPendentesDoMembro?: RevogarConvitesPendentesDoMembro;
  readonly contribuicaoRepository: ContribuicaoRepository;
  readonly recebedorRepository: RecebedorRepository;
  /** Evento BC — event metadata + invite content for the painel convite flow. */
  readonly eventoRepository: EventoRepository;
  readonly conviteRepository: ConviteRepository;
  readonly listaDeConvidadosRepository: ListaDeConvidadosRepository;
  /**
   * Pagamentos / Checkout adapters (aperture-xaha2). Wired for the FIRST
   * time here — the engine's pagamentos BC has been in-memory-test-only
   * until visitor checkout. `pagamentoProvider` AND `checkoutSessionProvider`
   * are the SAME instance (PagamentoProviderStripe in prod / fake otherwise),
   * which implements both ports. Repository persisted to Postgres. Event
   * publisher in-memory for now — no event consumers yet.
   */
  readonly pagamentoRepository: PagamentoRepository;
  readonly checkoutOperationRepository: CheckoutOperationRepository;
  readonly pagamentoProvider: PagamentoProvider;
  readonly checkoutSessionProvider: CheckoutSessionProvider;
  readonly pagamentoEventPublisher: PagamentoEventPublisher;
  readonly pixReceiptNotifier: (pagamento: Pagamento) => Promise<void>;
  /**
   * Inter PIX-in charge/reconciliation rail. ALWAYS bound (non-optional).
   * `COBRANCA_PIX_PROVIDER` selects the rail used for NEW checkouts, but does
   * not disable recovery of already-created Inter charges: when the complete
   * INTER_COB_* credential set remains present, the real adapter stays bound
   * after a rollback to `stripe` so webhooks and B4 reconciliation can finish
   * in-flight charges. `fake` stays deterministic for test composition.
   */
  readonly pixCobrancaProvider: PixCobrancaProvider;
  /**
   * aperture-s7njl — Inter statement reader (INTER_* banking credentials,
   * extrato.read). Consulted by the PIX reconciler before rejecting an
   * expired ATIVA cob and by admin "Conciliar com extrato". Bound wherever
   * the real cob adapter is (boot fails without credentials); null in fake
   * compositions.
   */
  readonly pixExtratoReader: PixExtratoReader | null;
  /**
   * aperture-kuw0o (B5): which PixCobrancaProvider binding is active —
   * the checkout saga routes metodo='pix' through the PIX-cobrança
   * branch when this is not 'stripe' (fake included, so e2e can drive
   * the QR flow). Mirrors env.COBRANCA_PIX_PROVIDER verbatim.
   */
  readonly cobrancaPixProviderKind: CobrancaPixProviderKind;
  /**
   * Durable Inter refund lifecycle. One database-backed adapter serves admin
   * retries and verified webhook completion; the finance adapter reads the
   * same table under the shared per-payment advisory-lock convention.
   */
  readonly pixCobrancaDevolucaoRepository: PixCobrancaDevolucaoRepository;
  /** Durable Stripe refund admission/result/convergence under the payout lock. */
  readonly stripeRefundOperationRepository: StripeRefundOperationRepository;
  /**
   * Financeiro BC — livro de lançamentos. Required by the
   * `finalizarPagamentoAprovado` use-case dispatched by the Stripe
   * webhook handler (aperture-24n36). In-memory for now: no Postgres
   * adapter exists yet for this BC (same trade-off as
   * `pagamentoEventPublisher` above). Swap when the Postgres adapter
   * lands.
   */
  readonly livroFinanceiroRepository: LivroFinanceiroRepository;
  /**
   * Taxas BC — provider of fee rules per plataforma+tipo. v1 uses the
   * in-memory seed (eunenem: 8.98% on every payment type). When operators need
   * dynamic per-plataforma fees, swap for a Postgres-backed provider.
   */
  readonly provedorRegraTaxa: ProvedorRegraTaxa;
  readonly observability: Observability;
  /**
   * Normalized allowlist of operator emails permitted into the `/admin` surface
   * (aperture-4n222). Parsed once at boot from `ADMIN_ALLOWED_EMAILS`. Read by
   * the server-side `adminProcedure` gate (the security boundary) AND `auth.me`'s
   * `isAdmin` flag — single source so enforcement + UI signal never drift.
   * Empty = nobody is admin = fail-closed.
   */
  readonly adminAllowedEmails: ReadonlySet<string>;
  readonly clock: () => Date;
  /** Cookie name shared by the engine's BetterAuth sessions table + our tRPC procedures. */
  readonly sessionCookieName: string;
  /**
   * Public origin of the eunenem-server (= `env.BETTER_AUTH_URL`), passed
   * through so the visitor-checkout tRPC procedures can build a
   * `returnUrl` for Stripe's embedded checkout without reading
   * `process.env` at call time (aperture-vkrkm). Same value the BetterAuth
   * runtime uses for its `baseURL`; centralised here so a single env
   * change moves both surfaces in lockstep.
   */
  readonly publicOrigin: string;
  /**
   * Number of trusted reverse-proxy hops between the origin process and
   * the public internet (aperture-uc2ix + aperture-3pqt7). Used by
   * `trustedClientIp` to read the rightmost-N entries of `X-Forwarded-For`.
   * Dev (no proxy): 0. Single-proxy prod (Dokploy/Nginx): 1.
   * Cloudflare → Nginx → app: 2. Pick wrong = security failure; see
   * `trusted-client-ip.ts` for rationale.
   */
  readonly trustedHopCount: number;
  /**
   * Per-deployment salt for hashing client PII (email, IP) in structured
   * logs + sessions.ip_address (aperture-3pqt7 / T9). REQUIRED in production
   * (≥32 chars). Rotating breaks log correlation across rotations —
   * intentional; treat as tier-1 secret alongside session signing keys.
   */
  readonly logPiiHashSalt: string;
  /**
   * Webhook event archive (aperture-1n6u8). Stripe webhook handler
   * writes raw events here BEFORE signature verification for forensic
   * audit + retry idempotency + provider-migration survival. NOT a
   * domain concept — lives at the infrastructure boundary.
   */
  readonly webhookEventArchive: WebhookEventArchive;
  /**
   * Object storage (aperture-kcasm). Emits presigned PUT URLs so the client
   * uploads profile photos directly to the MinIO bucket. Gated on
   * MINIO_ENDPOINT: configured → ObjectStorageMinio; otherwise a fallback
   * that throws on use (so a fresh-clone dev boot doesn't crash but photo
   * upload fails loudly). NOT a domain concept — infrastructure boundary.
   */
  readonly objectStorage: ObjectStorage;
  /**
   * Server-side analytics sink (aperture-ppuay PR2). Fires server-truth events
   * (payment approved, account created, login, campaign created, repasse, RSVP)
   * with distinct_id = idConta. Gated real-vs-noop on MIXPANEL_TOKEN, mirroring
   * objectStorage / pagamentoProvider — no token → no-op (mounts-dark). NOT a
   * domain concept — an infrastructure boundary; never a boot guard.
   *
   * Call sites invoke it as `serverAnalytics?.track(...)`: a non-critical
   * observability sink must NEVER break a request path, so an absent sink
   * (e.g. a partial test double that omits it) no-ops rather than throwing —
   * the same "never throw into a request" guarantee the sink itself upholds.
   */
  readonly serverAnalytics: ServerAnalytics;
  readonly adminTraffic: AdminTrafficReader;
  /**
   * aperture-vvh2j — automated PIX repasse infrastructure.
   *
   * `boss` is the shared pg-boss instance (backed by DATABASE_URL). Its
   * lifecycle (start/createQueue/work/stop) is owned by the composition root
   * in server.tsx — buildServerDeps only constructs it. The
   * `repasseJobEnqueuer` (pg-boss adapter) rides the SAME instance so the
   * transactional enqueue (job INSERT on the FSM-write's connection) works.
   * `transferenciaProvider` is the PIX transfer rail: the deterministic fake
   * in dev/staging, and the real Inter adapter in prod once aperture-ju5w2
   * lands (today `'inter'` is boot-guarded to throw). All three are shared
   * singletons — no per-request state.
   */
  readonly boss: PgBoss;
  readonly providerFeeSync: ProviderFeeSync;
  readonly interFeeSync: InterFeeSync;
  /**
   * account_ref da conta Inter que o `interFeeSync` lê (o mesmo
   * `InterProcessingFeeReader.accountRef`); null sem credenciais. A aba
   * Despesas (aperture-5qoz0 PR3) só lê scans/eventos desta conta.
   */
  readonly interFeeAccountRef: string | null;
  readonly repasseJobEnqueuer: RepasseJobEnqueuer;
  readonly transferenciaProvider: TransferenciaProvider;
  /**
   * aperture-477nz — INTER_EXTRATO_VERIFIED parsed to a boolean. Gates the
   * confirmar search fallback's zero-candidate auto-falhou (see the env docs).
   */
  readonly extratoVerified: boolean;
  /**
   * aperture-dh1k7 — config NFSE_* da prévia mensal da NFS-e. Tolerante:
   * ausente/inválido vira `problemas` e nunca derruba o boot. Carrega o
   * certificado (senha/PFX em campos privados, nunca serializados).
   */
  readonly nfse: NfseConfig;
  /**
   * aperture-wp6j6 — cliente mTLS do Sistema Nacional NFS-e por ambiente.
   * Testes injetam um que aponta para o fake HTTPS.
   */
  readonly nfseClienteSefin: FabricaClienteSefin;
}

/**
 * Fallback ObjectStorage for unconfigured (MINIO_* absent) boots. Lets a
 * fresh-clone `pnpm dev` start; any photo-upload attempt fails loudly
 * instead of silently 500ing on a half-wired adapter.
 */
class ObjectStorageNaoConfigurado implements ObjectStorage {
  async emitirUrlUploadPresignada(_input: EmitirUrlUploadInput): Promise<UrlUploadPresignada> {
    throw new Error('storage não configurado (MINIO_* ausente)');
  }

  async emitirUrlUploadPresignadaItem(
    _input: EmitirUrlUploadItemInput,
  ): Promise<UrlUploadPresignada> {
    throw new Error('storage não configurado (MINIO_* ausente)');
  }

  async emitirUrlUploadPresignadaCampanha(
    _input: EmitirUrlUploadCampanhaInput,
  ): Promise<UrlUploadPresignada> {
    throw new Error('storage não configurado (MINIO_* ausente)');
  }

  async emitirUrlUploadPresignadaCatalogo(
    _input: EmitirUrlUploadCatalogoInput,
  ): Promise<UrlUploadPresignada> {
    throw new Error('storage não configurado (MINIO_* ausente)');
  }

  urlPublica(_objectKey: string): string {
    // Only reached if a profile already has a stored photo key, which can't
    // happen without MINIO configured (upload requires it). Fail loudly.
    throw new Error('storage não configurado (MINIO_* ausente)');
  }

  extrairKey(urlOuKey: string): string {
    // Pure normalization — no base to strip without an endpoint. A bare key
    // passes through unchanged; safe to call even unconfigured.
    return urlOuKey;
  }
}

/**
 * aperture-18j3j — throw-on-use PixCobrancaProvider for
 * COBRANCA_PIX_PROVIDER='stripe' (the default). Mirrors the
 * ObjectStorageNaoConfigurado precedent above: under 'stripe', PIX checkout
 * routes through the existing Stripe path and NOTHING should ever call this
 * port — so every method throws loudly, naming the selector env var, instead
 * of silently faking a charge and masking a routing/wiring bug.
 */
class PixCobrancaNaoConfigurado implements PixCobrancaProvider {
  private static erro(metodo: string): Error {
    return new Error(
      `PixCobrancaProvider não configurado (COBRANCA_PIX_PROVIDER='stripe'): ` +
        `${metodo} nunca deve ser chamado no caminho Stripe — ` +
        `selecione 'inter' ou 'fake' para usar o rail de cobrança PIX (aperture-18j3j).`,
    );
  }

  async criarCobranca(_input: CriarCobrancaInput): Promise<CobrancaCriada> {
    throw PixCobrancaNaoConfigurado.erro('criarCobranca');
  }

  async consultarCobranca(_txid: string): Promise<ConsultarCobrancaResult> {
    throw PixCobrancaNaoConfigurado.erro('consultarCobranca');
  }

  async solicitarDevolucao(_input: SolicitarDevolucaoInput): Promise<DevolucaoOutcome> {
    throw PixCobrancaNaoConfigurado.erro('solicitarDevolucao');
  }

  async consultarDevolucao(_input: ConsultarDevolucaoInput): Promise<DevolucaoOutcome> {
    throw PixCobrancaNaoConfigurado.erro('consultarDevolucao');
  }
}

const INTER_COB_CREDENTIAL_KEYS = [
  'INTER_COB_BASE_URL',
  'INTER_COB_CLIENT_ID',
  'INTER_COB_CLIENT_SECRET',
  'INTER_COB_SCOPE',
  'INTER_COB_CERT_BASE64',
  'INTER_COB_KEY_BASE64',
  'INTER_COB_PIX_KEY',
] as const;

type InterCobrancaAdapterBindingEnv = Readonly<
  Record<(typeof INTER_COB_CREDENTIAL_KEYS)[number], string> & {
    COBRANCA_PIX_PROVIDER: CobrancaPixProviderKind;
    NODE_ENV: 'development' | 'production' | 'test';
  }
>;

function hasCompleteInterCobrancaCredentials(env: InterCobrancaAdapterBindingEnv): boolean {
  return INTER_COB_CREDENTIAL_KEYS.every((key) => env[key].trim().length > 0);
}

/**
 * Single source of truth for binding the real Inter cobranca adapter.
 *
 * Real Inter binding is structurally production-only. In production,
 * complete credentials deliberately keep the adapter available after the
 * checkout selector rolls back to Stripe so in-flight Inter charges can still
 * settle through the webhook or reconciliation worker.
 */
export function shouldBindInterCobrancaAdapter(env: InterCobrancaAdapterBindingEnv): boolean {
  return (
    env.NODE_ENV === 'production' &&
    (env.COBRANCA_PIX_PROVIDER === 'inter' ||
      (env.COBRANCA_PIX_PROVIDER === 'stripe' && hasCompleteInterCobrancaCredentials(env)))
  );
}

/**
 * Env vars consumed at boot. **All required in production** (T6 from recon
 * §4 — no defaults that leak into prod). Dev defaults live in `.env.example`
 * so a fresh clone can `pnpm dev` without crashing on missing secrets;
 * production deploys MUST override every value.
 */
const ServerEnvSchema = z
  .object({
    /** ≥32 chars per BetterAuth's signing requirements (T6 from recon §4). */
    BETTER_AUTH_SECRET: z
      .string()
      .min(32, 'BETTER_AUTH_SECRET must be at least 32 chars (HMAC signing key)'),
    /** Public origin of the eunenem-server (e.g. https://eunenem.programaincluir.org). */
    BETTER_AUTH_URL: z.url('BETTER_AUTH_URL must be a valid URL'),
    /**
     * Comma-separated explicit allowlist of trusted origins (T6 — no wildcards,
     * append don't replace). Engine appends BETTER_AUTH_URL automatically;
     * this list is additive for cross-origin cookie-bearing requests (e.g.
     * local-dev front-end on a different port).
     */
    TRUSTED_ORIGINS: z.string().min(1, 'TRUSTED_ORIGINS required (comma-separated)'),
    /**
     * Comma-separated allowlist of operator emails permitted into the `/admin`
     * surface (aperture-4n222). Parsed into a normalized Set on ServerDeps and
     * read by BOTH the server-side `adminProcedure` gate and the `auth.me`
     * `isAdmin` flag. OPTIONAL with a default of '' — unset/empty = nobody is
     * admin = fail-closed (the admin area locks down rather than opening up).
     * Seeded in prod (Dokploy env) with franciscomateusvg@gmail.com; extending
     * the admin set is an env edit, no code migration/deploy.
     */
    ADMIN_ALLOWED_EMAILS: z.string().default(''),
    /**
     * Postgres connection string for the engine's domain + BetterAuth tables.
     * Both schemas live in the same DB. Migrations are owned by the engine
     * repo (`pnpm db:migrate` from the engine root) — eunenem-server is a
     * consumer, not a schema owner.
     */
    DATABASE_URL: z
      .string()
      .min(1, 'DATABASE_URL required (postgres connection string for the engine schema)'),
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PROVIDER_FEES_ENABLED: z.enum(['true', 'false']).default('false'),
    /**
     * Stripe server-side keys (aperture-xaha2). REQUIRED in production
     * for the PagamentoProviderStripe DI gate. In development/test the
     * fake provider is wired instead and these stay optional (empty
     * strings allowed for fresh-clone `pnpm dev` workflows).
     *
     * STRIPE_PUBLISHABLE_KEY is consumed by the client bundle via
     * esbuild's `define` (see build.mjs) — it must be set at BUILD time,
     * not just runtime, for the embedded checkout to mount.
     *
     * STRIPE_WEBHOOK_SECRET is consumed by the /api/webhooks/stripe
     * handler (aperture-24n36) for signature verification. Local dev:
     * `stripe listen --forward-to localhost:3001/api/webhooks/stripe`
     * prints a per-session whsec_xxx; paste it into .env.
     */
    STRIPE_PUBLISHABLE_KEY: z.string().default(''),
    STRIPE_SECRET_KEY: z.string().default(''),
    STRIPE_WEBHOOK_SECRET: z.string().default(''),
    /**
     * TEST-ONLY DI seam (aperture-07x5c). When '1', binds the deterministic
     * PagamentoProviderFake even though STRIPE_SECRET_KEY is set. This lets a
     * test server (the e2e :3003 webhook server) keep getStripe() alive for
     * webhook signature verification — `getStripe().webhooks.constructEvent`
     * is pure local HMAC, needs a dummy key, makes no API call — while
     * stubbing the settlement round-trip (`solicitarPagamento` re-retrieves
     * the Checkout Session via the Stripe API, which cannot work without a
     * live account). HARD-DISABLED in production by the superRefine below, so
     * it can never silently down-grade the real provider on a prod deploy.
     */
    E2E_FAKE_PAGAMENTO_PROVIDER: z.string().default(''),
    /**
     * TEST-ONLY composition seam. The local Playwright topology boots three
     * servers against one PostgreSQL/pg-boss database, but only :3004 owns the
     * fake Inter cobrança provider. Disable the PIX reconciliation worker on
     * :3002/:3003 so a Stripe-configured worker cannot claim an Inter-shaped
     * due row and hold its durable lease before :3004 reads it. Empty by
     * default and forbidden in production by the superRefine below.
     */
    E2E_DISABLE_PIX_RECONCILIATION_WORKER: z.string().default(''),
    /**
     * TEST-ONLY seam (aperture-bqvb5). Thank-you emails fail closed without
     * SMTP: `enviarEmailAgradecimento` is null and the router refuses, so a
     * gift is never marked thanked when nothing was sent. The local Playwright
     * servers have no SMTP; `'1'` lets them exercise the flow through the
     * no-op transport. Forbidden in production by the superRefine below.
     */
    E2E_EMAIL_NOOP: z.string().default(''),
    /**
     * aperture-vvh2j — automated PIX repasse rail selector. `'fake'` (default)
     * binds the deterministic in-process TransferenciaProviderFake; `'inter'`
     * selects the real Banco Inter PIX transfer adapter. The real adapter does
     * NOT exist yet (aperture-ju5w2) — until it lands, `'inter'` throws at boot
     * (see the buildServerDeps boot guard). Additionally hard-gated by the
     * superRefine below: `'inter'` is ONLY permitted when NODE_ENV==='production'
     * so a staging/dev deploy can NEVER structurally fire a real money transfer.
     */
    TRANSFERENCIA_PROVIDER: z.enum(['fake', 'inter']).default('fake'),
    /**
     * aperture-4ifbm — enable MAGIC-CHAVE outcome selection on the FAKE transfer
     * rail for browser E2E. Default 'false'. When 'true' AND the fake is bound,
     * `pagarPix` selects its outcome from a magic marker in the recebedor's
     * chave PIX (see TransferenciaProviderFake / parseE2eMagicChave), letting a
     * single booted server produce any repasse outcome per-test. Ignored when
     * TRANSFERENCIA_PROVIDER='inter' (the real adapter has no magic path). Set
     * by Peppy on the E2E env only; off everywhere else.
     */
    EUNENEM_FAKE_E2E_MAGIC: z.enum(['true', 'false']).default('false'),
    /**
     * aperture-1y6ar — staging-only fake PIX checkout convenience. When true,
     * ordinary (non-magic) fake charges conclude on their first poll. Opt-in
     * and false by default so existing unit/E2E scenarios retain the fake's
     * long-standing `ativa` behavior. Magic outcomes are evaluated first by
     * PixCobrancaProviderFake and therefore remain authoritative.
     */
    EUNENEM_FAKE_PIX_AUTOCOMPLETE: z.enum(['true', 'false']).default('false'),
    /**
     * aperture-ju5w2 — Banco Inter Banking API credentials for the real PIX
     * transfer rail. ALL optional with '' defaults so a fresh-clone / fake-rail
     * boot never crashes; the superRefine below makes them REQUIRED (non-empty)
     * whenever TRANSFERENCIA_PROVIDER==='inter'. Sourced from Infisical only —
     * never compose files, never Dokploy env fields for the secret material.
     * INTER_CERT_BASE64 / INTER_KEY_BASE64 are base64-encoded PEM (client cert +
     * private key for mTLS); decoded to PEM text at construction. INTER_BASE_URL
     * is the environment root (prod cdpj.partners.bancointer.com.br). The mTLS
     * handshake uses DEFAULT TLS verification — no bypass anywhere.
     */
    INTER_BASE_URL: z.string().default(''),
    INTER_CLIENT_ID: z.string().default(''),
    INTER_CLIENT_SECRET: z.string().default(''),
    INTER_SCOPE: z.string().default(''),
    INTER_CERT_BASE64: z.string().default(''),
    INTER_KEY_BASE64: z.string().default(''),
    INTER_CONTA_CORRENTE: z.string().default(''),
    /**
     * aperture-477nz — has the Inter extrato/search response SHAPE been
     * empirically verified against a real outbound PIX? Default 'false'. While
     * false, the confirmar search fallback NEVER auto-`falhou`s on zero
     * candidates (a shape mismatch silently drops real rows) — it escalates to
     * needs-manual-resolution instead. Flip to 'true' ONLY after a prod/sandbox
     * smoke fires a R$1 PIX and confirms buscarPagamentos finds it.
     */
    INTER_EXTRATO_VERIFIED: z.enum(['true', 'false']).default('false'),
    /** aperture-dh1k7 — NFSE_* crus; validados por `parseNfseConfig`. */
    ...NfseEnvShape,
    /**
     * aperture-18j3j (B7 of 2j2j1) — PIX-in charge rail selector (spec §6).
     * `'stripe'` (default → zero behavior change at merge): PIX checkout keeps
     * the existing Stripe path and the pixCobrancaProvider dep is a
     * throw-on-use stub. `'inter'`: real Banco Inter cobrança adapter
     * (immediate PIX charge + devolução), requires the full INTER_COB_* set
     * below. `'fake'`: deterministic in-process fake (CI/dev). Rollback is a
     * config flip back to 'stripe' — no data migration.
     */
    COBRANCA_PIX_PROVIDER: z.enum(['stripe', 'inter', 'fake']).default('stripe'),
    /**
     * aperture-18j3j — Banco Inter PIX cobrança (PIX-in) credentials. A
     * SEPARATE Inter integration from the INTER_* transferência set above
     * (different scopes: cob.write cob.read pix.read pix.write webhook.*).
     * ALL optional with '' defaults so fresh-clone / stripe / fake boots never
     * crash; the superRefine below makes them REQUIRED (non-empty) whenever
     * COBRANCA_PIX_PROVIDER==='inter'. Sourced from Infisical only — never
     * compose files. CERT/KEY are base64-encoded PEM (mTLS client cert +
     * private key), decoded at construction; default TLS verification, no
     * bypass. INTER_COB_PIX_KEY is the receiving PIX key the charges are
     * issued against (cob + webhook are both keyed on it).
     */
    INTER_COB_BASE_URL: z.string().default(''),
    INTER_COB_CLIENT_ID: z.string().default(''),
    INTER_COB_CLIENT_SECRET: z.string().default(''),
    INTER_COB_SCOPE: z.string().default(''),
    INTER_COB_CERT_BASE64: z.string().default(''),
    INTER_COB_KEY_BASE64: z.string().default(''),
    INTER_COB_PIX_KEY: z.string().default(''),
    /**
     * Trusted reverse-proxy hop count (aperture-uc2ix). Default 0 for
     * dev (no proxy in front of localhost:3001). Prod MUST set this
     * to 1+ matching deploy topology — see ServerDeps.trustedHopCount.
     */
    TRUSTED_HOP_COUNT: z.coerce.number().int().nonnegative().default(0),
    /**
     * Per-deployment salt for client-PII hashing (aperture-3pqt7).
     * REQUIRED in production (≥32 chars). Generate via
     * `openssl rand -hex 32`.
     */
    LOG_PII_HASH_SALT: z.string().default(''),
    /**
     * MinIO / S3-compatible object storage (aperture-kcasm). Powers
     * presigned-PUT profile-photo uploads. All optional with '' defaults so
     * a fresh-clone dev boot doesn't crash; when MINIO_ENDPOINT is present
     * the real adapter is wired, otherwise photo upload fails loudly at use.
     *
     * MINIO_REGION is a placeholder (MinIO ignores it but aws-sdk requires a
     * value) — defaults to us-east-1.
     */
    MINIO_ENDPOINT: z.string().default(''),
    MINIO_REGION: z.string().default('us-east-1'),
    MINIO_ACCESS_KEY: z.string().default(''),
    MINIO_SECRET_KEY: z.string().default(''),
    MINIO_BUCKET: z.string().default('eunenem-perfil-fotos'),
    /**
     * aperture-gejcw — canonical old-system origin. The 1.0 /campanhas card +
     * the legacy bridge derive every legacy URL from this, so the domain swap
     * is config-only. Compose wires `${LEGACY_SITE_ORIGIN:-}` → unset arrives
     * as an EMPTY STRING (not undefined), so `.default('')` + the prod
     * superRefine guard below (fail if empty in production).
     */
    LEGACY_SITE_ORIGIN: z.string().default(''),
    /**
     * aperture-ppuay — Mixpanel project token (PUBLIC write-only ingestion key,
     * safe in compose env + client-side). Injected into the client at runtime
     * via serializeRuntimeEnv (window.__EUNENEM_ENV__.mixpanelToken) and read
     * directly by the server-side Mixpanel adapter. Absent → both sinks stay
     * dark (mounts-dark, NO boot-guard — analytics is non-critical).
     */
    MIXPANEL_TOKEN: z.string().default(''),
    // Server-only read credentials: NEVER include these in client runtime env.
    MIXPANEL_PROJECT_ID: z.string().default(''),
    MIXPANEL_SERVICE_ACCOUNT_USERNAME: z.string().default(''),
    MIXPANEL_SERVICE_ACCOUNT_SECRET: z.string().default(''),
    MIXPANEL_API_REGION: z.string().default('US'),
    /**
     * Google OAuth credentials (aperture-8655f). Both OPTIONAL so the server
     * still boots in environments without them — when EITHER is absent the
     * google social provider is NOT registered (magic-link remains available
     * when SMTP is configured).
     * Set in the deploy env (Dokploy) by the infra owner; the SECRET is never
     * committed. The OAuth callback lands at the BetterAuth-standard
     * `<BETTER_AUTH_URL>/api/auth/callback/google` path (auth.handler is
     * mounted at /api/auth/* in server.tsx).
     */
    GOOGLE_CLIENT_ID: z.string().optional(),
    GOOGLE_CLIENT_SECRET: z.string().optional(),
    /**
     * aperture-y5ual — Microsoft (Entra) OAuth, mirrors GOOGLE_*. Same
     * conditional-registration posture: when CLIENT_ID/SECRET are absent the
     * microsoft provider is NOT registered (magic-link remains available). The
     * SECRET is set in the deploy env (Dokploy), never committed. Callback
     * lands at `<BETTER_AUTH_URL>/api/auth/callback/microsoft`.
     * TENANT_ID defaults to 'common' (multi-tenant work/school + personal
     * accounts); the operator can pin a single tenant later via env without a
     * code change — the provider itself also falls back to 'common'.
     */
    MICROSOFT_CLIENT_ID: z.string().optional(),
    MICROSOFT_CLIENT_SECRET: z.string().optional(),
    MICROSOFT_TENANT_ID: z.string().optional().default('common'),
    /**
     * SMTP transport for tenant-scoped magic-link authentication. The plugin
     * registers only when HOST/USER/PASS are all configured.
     */
    LIFECYCLE_EMAIL_ENABLED: z.enum(['true', 'false']).default('false'),
    LIFECYCLE_EMAIL_LAUNCH_AT: z.iso.datetime({ offset: true }).optional(),
    LIFECYCLE_EMAIL_ALLOWED_RECIPIENTS: z.string().optional(),
    LIFECYCLE_EMAIL_ALLOW_ALL_RECIPIENTS: z.enum(['true', 'false']).default('false'),
    SMTP_HOST: z.string().optional(),
    SMTP_PORT: z.coerce.number().int().positive().optional().default(587),
    SMTP_USER: z.string().optional(),
    SMTP_PASS: z.string().optional(),
    SMTP_FROM: z.string().optional().default('EuNenem <oi@eunenem.com>'),
    SMTP_SECURE: z
      .enum(['true', 'false'])
      .optional()
      .default('false')
      .transform((v) => v === 'true'),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production') {
      // aperture-gejcw — LEGACY_SITE_ORIGIN is the canonical old-system origin
      // the 1.0 /campanhas card + legacy bridge derive from. It MUST be set in
      // production, else the card would render a self-looping/broken link after
      // the domain swap. Compose passes `${LEGACY_SITE_ORIGIN:-}` so unset =
      // EMPTY STRING — guard on trimmed length, not undefined.
      if (env.LEGACY_SITE_ORIGIN.trim().length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['LEGACY_SITE_ORIGIN'],
          message:
            'LEGACY_SITE_ORIGIN required in production (the 1.0 card + legacy bridge derive every legacy URL from it).',
        });
      }
      if (env.STRIPE_SECRET_KEY.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['STRIPE_SECRET_KEY'],
          message: 'STRIPE_SECRET_KEY required in production (Stripe adapter is the prod default).',
        });
      }
      if (env.STRIPE_PUBLISHABLE_KEY.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['STRIPE_PUBLISHABLE_KEY'],
          message: 'STRIPE_PUBLISHABLE_KEY required in production (client bundle needs it at build time).',
        });
      }
      if (env.STRIPE_WEBHOOK_SECRET.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['STRIPE_WEBHOOK_SECRET'],
          message: 'STRIPE_WEBHOOK_SECRET required in production (signature verification gate).',
        });
      }
      if (env.LOG_PII_HASH_SALT.length < 32) {
        ctx.addIssue({
          code: 'custom',
          path: ['LOG_PII_HASH_SALT'],
          message:
            'LOG_PII_HASH_SALT required in production (≥32 chars; client-PII hashing salt).',
        });
      }
      if (env.TRUSTED_HOP_COUNT < 1) {
        ctx.addIssue({
          code: 'custom',
          path: ['TRUSTED_HOP_COUNT'],
          message:
            'TRUSTED_HOP_COUNT must be ≥1 in production (set to the number of trusted reverse-proxy hops; rate-limit + audit log accuracy depends on it).',
        });
      }
      if (env.E2E_FAKE_PAGAMENTO_PROVIDER.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['E2E_FAKE_PAGAMENTO_PROVIDER'],
          message:
            'E2E_FAKE_PAGAMENTO_PROVIDER must NOT be set in production — it is a test-only DI seam that stubs the real Stripe payment provider (aperture-07x5c).',
        });
      }
      if (env.E2E_EMAIL_NOOP.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['E2E_EMAIL_NOOP'],
          message:
            'E2E_EMAIL_NOOP must NOT be set in production — thank-you emails must fail closed without SMTP (aperture-bqvb5).',
        });
      }
      if (env.E2E_DISABLE_PIX_RECONCILIATION_WORKER.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['E2E_DISABLE_PIX_RECONCILIATION_WORKER'],
          message:
            'E2E_DISABLE_PIX_RECONCILIATION_WORKER must NOT be set in production — production recovery workers must always register.',
        });
      }
    }
    // aperture-9wqh1 — MINIO_ENDPOINT, when set, MUST be a URL the BROWSER can
    // reach. The perfil/capa/historia photo pipeline signs a presigned PUT and
    // persists a bare object KEY; the public page re-derives the <img src> as
    // `${MINIO_ENDPOINT}/${bucket}/${key}`. So BOTH the browser upload AND every
    // public image render resolve against MINIO_ENDPOINT. If it is the INTERNAL
    // MinIO service host (e.g. http://eunenem-minio:9000) instead of the public
    // per-stack domain, the browser PUT fails to resolve (upload never persists)
    // AND every <img> points at an unreachable host (blue-? broken placeholder)
    // — exactly the reported symptom, shipped silently. Fail fast at boot:
    // public endpoints require HTTPS and credentials never belong in a public
    // URL. Plain HTTP remains available only on loopback for local MinIO.
    if (env.MINIO_ENDPOINT.length > 0) {
      let hostname: string | null = null;
      let scheme: string | null = null;
      let hasCredentials = false;
      try {
        const parsed = new URL(env.MINIO_ENDPOINT);
        hostname = parsed.hostname;
        scheme = parsed.protocol;
        hasCredentials = parsed.username !== '' || parsed.password !== '';
      } catch {
        hostname = null;
      }
      const localhostHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
      const isLoopback = hostname !== null && localhostHosts.has(hostname);
      const isIpLiteral = hostname !== null && isIpLiteralHostname(hostname);
      const isPrivateOrSpecialIp =
        hostname !== null && isPrivateOrSpecialIpHostname(hostname);
      const localDevelopmentLoopback =
        env.NODE_ENV !== 'production' && isLoopback;
      const browserReachable =
        hostname !== null &&
        !hasCredentials &&
        (scheme === 'https:' || (scheme === 'http:' && isLoopback)) &&
        (hostname.includes('.') || isIpLiteral || isLoopback) &&
        (!isPrivateOrSpecialIp || localDevelopmentLoopback) &&
        (env.NODE_ENV !== 'production' || !isLoopback);
      if (!browserReachable) {
        ctx.addIssue({
          code: 'custom',
          path: ['MINIO_ENDPOINT'],
          message:
            "MINIO_ENDPOINT must be a credential-free HTTPS public URL (e.g. https://storage-eunenem.<host>) or a loopback URL for local development. Internal service hosts, private/special numeric IPs, and non-loopback HTTP are rejected. It backs both the browser presigned PUT and every public <img> src.",
        });
      }
    }
    // aperture-vvh2j — the real Inter PIX transfer rail may ONLY be selected
    // in production. A staging/dev deploy selecting 'inter' is a
    // structural error: it must never be able to fire a real money transfer.
    if (env.TRANSFERENCIA_PROVIDER === 'inter' && env.NODE_ENV !== 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['TRANSFERENCIA_PROVIDER'],
        message:
          "TRANSFERENCIA_PROVIDER='inter' is only allowed when NODE_ENV==='production' — staging/dev must never select the real PIX transfer rail (aperture-vvh2j).",
      });
    }
    // aperture-ju5w2 — when the real Inter rail is selected, every credential
    // must be present. Fail fast at boot with a precise message rather than
    // half-wiring a rail that would throw on the first payment.
    if (env.TRANSFERENCIA_PROVIDER === 'inter') {
      const requeridos = [
        'INTER_BASE_URL',
        'INTER_CLIENT_ID',
        'INTER_CLIENT_SECRET',
        'INTER_SCOPE',
        'INTER_CERT_BASE64',
        'INTER_KEY_BASE64',
      ] as const;
      for (const chave of requeridos) {
        if (!env[chave] || env[chave].trim() === '') {
          ctx.addIssue({
            code: 'custom',
            path: [chave],
            message: `${chave} is required when TRANSFERENCIA_PROVIDER='inter' (aperture-ju5w2).`,
          });
        }
      }
    }
    // aperture-18j3j — the real Inter PIX-in rail is production-only. Staging,
    // development, and E2E use the deterministic fake provider; real Inter
    // credentials must never be required or activated outside production.
    if (env.COBRANCA_PIX_PROVIDER === 'inter' && env.NODE_ENV !== 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['COBRANCA_PIX_PROVIDER'],
        message:
          "COBRANCA_PIX_PROVIDER='inter' is only allowed when NODE_ENV==='production' — staging/dev must use the fake PIX charge rail (aperture-oljzt).",
      });
    }

    // In production, selecting Inter without every credential is a boot-time
    // misconfiguration. Fail closed rather than exposing a half-wired rail.
    if (env.NODE_ENV === 'production' && env.COBRANCA_PIX_PROVIDER === 'inter') {
      for (const chave of INTER_COB_CREDENTIAL_KEYS) {
        if (!env[chave] || env[chave].trim() === '') {
          ctx.addIssue({
            code: 'custom',
            path: [chave],
            message: `${chave} is required when COBRANCA_PIX_PROVIDER='inter' (aperture-18j3j).`,
          });
        }
      }
    }
  });

export type ServerEnv = z.infer<typeof ServerEnvSchema>;

/**
 * Validate process.env against the schema. **Throws at boot if anything is
 * missing or malformed** — no silent fallback in production. Dev defaults
 * live in `.env.example`, NOT in this validator.
 */
export function loadEnv(env: NodeJS.ProcessEnv = process.env): ServerEnv {
  const parsed = ServerEnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(
      `Invalid environment configuration:\n${issues}\n\nSee apps/eunenem-server/.env.example for the required variables.`,
    );
  }
  return parsed.data;
}

/**
 * Build all engine-side deps from validated env. Called ONCE at boot from
 * `server.tsx`.
 *
 * - Single Kysely instance powers BOTH the engine's domain repos AND the
 *   BetterAuth tables (anti-trap §8 #2 — pool-sharing, one Kysely, one
 *   migration runner).
 * - Authentication is passwordless: OAuth and the tenant-scoped magic-link
 *   plugin are the only account-entry paths.
 * - `PlataformaRepository` is in-memory (the seeded plataformas
 *   eunenem + eucasei live in the engine package). When Plataforma BC
 *   gets a Postgres adapter, swap it here.
 * - Pagamento provider DI is gated by NODE_ENV: Stripe in production,
 *   PagamentoProviderFake otherwise. The fake implements BOTH ports
 *   (PagamentoProvider + CheckoutSessionProvider) so dev/test flows
 *   exercise the same code paths the prod adapter takes.
 */
export function buildServerDeps(
  env: ServerEnv,
  testSmtpEndpoint?: { port: number; ca: string },
): ServerDeps & {
  lifecycleEmail: LifecycleEmailService;
  lifecycleEmailTokens: LifecycleEmailTokens;
  lifecycleEmailPreferences: LifecycleEmailPreferencesPostgres;
  consumirConvitesVerificados: (usuarioId: string, plataformaId: string) => Promise<void>;
  revogarConvitesPendentesDoMembro: RevogarConvitesPendentesDoMembro;
  contextoCompartilhamentoOnboarding: NonNullable<ServerDeps['contextoCompartilhamentoOnboarding']>;
} {
  const observability: Observability = {
    logger: new ConsoleLogger(),
    tracer: noopTracer(),
  };

  const db = createDatabase(env.DATABASE_URL);
  const catalogoRepository = new CatalogoRepositoryPostgres(db);
  const catalogoAdminAudit = new CatalogoAdminAuditPostgres(db);

  // Google OAuth (aperture-8655f) — CONDITIONAL on BOTH env vars being
  // present. When either is missing, `socialProviders` stays undefined and
  // criarAuth omits the key entirely; magic-link can still provide passwordless
  // entry. The server boots cleanly without Google credentials. The real
  // CLIENT_SECRET is set in the deploy env (Dokploy),
  // never committed.
  const googleConfigured =
    !!env.GOOGLE_CLIENT_ID?.length && !!env.GOOGLE_CLIENT_SECRET?.length;
  // aperture-y5ual — Microsoft (Entra) mirrors Google: registered ONLY when
  // BOTH env vars are present; otherwise omitted so BetterAuth boots without
  // Microsoft creds.
  const microsoftConfigured =
    !!env.MICROSOFT_CLIENT_ID?.length && !!env.MICROSOFT_CLIENT_SECRET?.length;

  // Build ONE socialProviders object so providers coexist. Two separate
  // conditional `...(x ? { socialProviders: {...} } : {})` spreads would
  // clobber each other (last-write-wins drops the first provider). We spread
  // the whole key in only when at least one provider is configured, preserving
  // the "undefined provider set still boots cleanly" safety property.
  const socialProviders = {
    ...(googleConfigured
      ? {
          google: {
            clientId: env.GOOGLE_CLIENT_ID as string,
            clientSecret: env.GOOGLE_CLIENT_SECRET as string,
          },
        }
      : {}),
    ...(microsoftConfigured
      ? {
          microsoft: {
            clientId: env.MICROSOFT_CLIENT_ID as string,
            clientSecret: env.MICROSOFT_CLIENT_SECRET as string,
            // 'common' = multi-tenant + personal MSAs. From env so the operator
            // can pin a single tenant later without a code change; the provider
            // also defaults to 'common' when this is omitted.
            tenantId: env.MICROSOFT_TENANT_ID,
          },
        }
      : {}),
  };

  if (testSmtpEndpoint && env.NODE_ENV !== 'test') {
    throw new Error('SMTP test endpoint forbidden outside tests');
  }
  const smtpConfigured =
    !!env.SMTP_HOST?.length && !!env.SMTP_USER?.length && !!env.SMTP_PASS?.length;
  const emailTransport: EmailTransport = smtpConfigured
    ? new EmailTransportNodemailer({
        host: env.SMTP_HOST as string,
        port: env.SMTP_PORT,
        user: env.SMTP_USER as string,
        pass: env.SMTP_PASS as string,
        from: env.SMTP_FROM,
        secure: env.SMTP_SECURE,
      }, testSmtpEndpoint)
    : new EmailTransportNoop(observability.logger);
  if (env.LIFECYCLE_EMAIL_ENABLED === 'true' && (!smtpConfigured || env.SMTP_HOST?.toLowerCase() !== 'smtp.sendgrid.net')) {
    throw new Error('Lifecycle emails require configured SendGrid SMTP; Noop is forbidden');
  }
  const pixReceiptNotifier = async (pagamento: Pagamento): Promise<void> => {
    const message = renderPixPaymentReceiptEmail(pagamento);
    if (message !== null) await emailTransport.enviar(message);
  };

  const authConfig: CriarAuthConfig = {
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    trustedOrigins: env.TRUSTED_ORIGINS.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    useSecureCookies: env.NODE_ENV === 'production',
    // Enable magic-link only with a real SMTP sender. PR #45's adapter scopes
    // the plugin's user lookup and all subsequent writes to EuNeném before the
    // verification flow can select or mutate an identity.
    ...(smtpConfigured
      ? {
          sendMagicLink: async ({ email, url }: { email: string; url: string }) => {
            await emailTransport.enviar(renderMagicLinkEmail(email, url));
          },
        }
      : {}),
    // aperture-dm7s3 — default platform id for adapter-created users (OAuth
    // signup). The Google profile carries no idPlataforma + the column is
    // notNull, so a new-user Google signup needs this injected. eunenem-server
    // is single-tenant for OAuth signup → the seeded ID_PLATAFORMA_EUNENEM.
    idPlataformaPadrao: ID_PLATAFORMA_EUNENEM,
    // Spread the social providers in ONLY when at least one is configured;
    // otherwise the key is absent and no social provider is registered.
    ...(Object.keys(socialProviders).length > 0 ? { socialProviders } : {}),
  };

  const auth = criarAuth(db, authConfig);

  const authService: AuthService = new AuthServiceBetterAuth(db, {
    clock: () => new Date(),
  });

  const usuarioRepository = new UsuarioRepositoryPostgres(db);
  const perfilCriadorRepository = new PerfilCriadorRepositoryPostgres(db);
  const perfilCampanhaRepository = new PerfilCampanhaRepositoryPostgres(db);
  const resgatePendenteRepository = new ResgatePendenteRepositoryPostgres(db);

  // Plataforma BC is still in-memory; the engine ships seeded values for
  // ID_PLATAFORMA_EUNENEM + ID_PLATAFORMA_EUCASEI via the seed array.
  const plataformaRepository = new PlataformaRepositoryMemory();

  // Arrecadação BC — Campanha + Recebedor + Contribuicao on Postgres, sharing
  // the same Kysely instance as the engine's domain repos (§8 #2 anti-trap).
  // p8i01 made Campanha+Recebedor required deps for the signup saga;
  // d6atj adds Contribuicao for the tRPC `contribuicao.*` procedures.
  // Order matters: CampanhaRepository depends on RecebedorRepository to
  // resolve the active recebedor.
  const recebedorRepository = new RecebedorRepositoryPostgres(db);
  const campanhaRepository = new CampanhaRepositoryPostgres(db, recebedorRepository);
  const campanhaMembrosRepository = new CampanhaMembrosRepositoryPostgres(db);
  const campanhaPrivacidadeRepository = new CampanhaPrivacidadeRepositoryPostgres(db);
  const contribuicaoRepository = new ContribuicaoRepositoryPostgres(db);
  const eventoRepository = new EventoRepositoryPostgres(db);
  const conviteRepository = new ConviteRepositoryPostgres(db);
  const listaDeConvidadosRepository = new ListaDeConvidadosRepositoryPostgres(db);

  // Pagamentos BC — first wiring (aperture-xaha2). Repository persisted
  // to Postgres (migration 011). Event publisher in-memory; no consumers
  // yet. Provider gated by NODE_ENV — same instance covers both ports
  // (PagamentoProvider + CheckoutSessionProvider).
  const pagamentoRepository = new PagamentoRepositoryPostgres(db);
  const checkoutOperationRepository = new CheckoutOperationRepositoryPostgres(db);
  const pagamentoEventPublisher = new PagamentoEventPublisherMemory();
  const pixCobrancaDevolucaoRepository = new PixCobrancaDevolucaoRepositoryPostgres(db);
  const stripeRefundOperationRepository = new StripeRefundOperationRepositoryPostgres(db);

  // Financeiro BC — postgres-backed livro (aperture-id3ay, migration
  // 012). Before this swap, the memory adapter was losing every
  // saga's lancamentos on tsx-watch reload / production deploy. The
  // recebedorRepository is passed so the adapter can delegate
  // `findRecebedorAtivoPorIdCampanha` to Arrecadação (cross-BC read;
  // Financeiro doesn't own recebedor data — same pattern as the
  // memory adapter).
  const livroFinanceiroRepository = new LivroFinanceiroRepositoryPostgres(
    db,
    recebedorRepository,
  );

  // Payment webhook archive (aperture-1n6u8) — postgres-backed by
  // migration 016. The Stripe webhook handler writes to this BEFORE
  // signature verification (write-before-verify discipline; see
  // src/adapters/webhook-archive/stripe-webhook-pipeline.ts).
  const webhookEventArchive = new WebhookEventArchivePostgres(db);

  // Object storage (aperture-kcasm) — gate on MINIO_ENDPOINT presence,
  // mirroring the Stripe-key gate above. Configured → real MinIO adapter
  // (presigned PUT). Otherwise a fallback that throws on use, so a
  // fresh-clone `pnpm dev` boots but photo upload fails loudly instead of
  // half-wiring a broken adapter.
  let objectStorage: ObjectStorage;
  if (env.MINIO_ENDPOINT.length > 0) {
    objectStorage = new ObjectStorageMinio({
      endpoint: env.MINIO_ENDPOINT,
      region: env.MINIO_REGION,
      accessKeyId: env.MINIO_ACCESS_KEY,
      secretAccessKey: env.MINIO_SECRET_KEY,
      bucket: env.MINIO_BUCKET,
    });
  } else {
    objectStorage = new ObjectStorageNaoConfigurado();
  }

  // Server analytics sink (aperture-ppuay PR2) — gate on MIXPANEL_TOKEN,
  // mirroring the objectStorage/pagamentoProvider real-vs-noop gate. Present →
  // real Mixpanel Node sink; otherwise a no-op (mounts-dark, byte-identical to
  // the client sink's tokenless behavior). Analytics is non-critical: no boot
  // guard, the no-op branch is a first-class configuration.
  let serverAnalytics: ServerAnalytics;
  if (env.MIXPANEL_TOKEN.length > 0) {
    serverAnalytics = new ServerAnalyticsMixpanel(env.MIXPANEL_TOKEN);
  } else {
    serverAnalytics = new ServerAnalyticsNaoConfigurado();
  }

  let pagamentoProvider: PagamentoProvider;
  let checkoutSessionProvider: CheckoutSessionProvider;
  // aperture-ozlcr: gate on STRIPE_SECRET_KEY presence, NOT NODE_ENV.
  //
  // Originally this gated on `NODE_ENV === 'production'`. That broke
  // operator's daily dev workflow: to exercise the real Stripe integration
  // locally (test-mode keys + `stripe listen --forward-to ...`), the
  // operator would have to flip NODE_ENV=production, which has side
  // effects (Secure cookie flag rejects HTTP cookies on localhost, log
  // verbosity drops, etc). Stripe.js then rejects the fake adapter's
  // `cs_fake_xxx` clientSecrets with:
  //   IntegrationError: Unable to parse client secret. Please ensure you
  //   are using a valid embedded Checkout client secret.
  //
  // Better gate: bind the real Stripe adapter whenever STRIPE_SECRET_KEY
  // is configured (test-mode in dev, live in prod). Fall back to the fake
  // adapter only for fresh-clone configurations where no Stripe secret is
  // present — a brand-new repo clone can still `pnpm dev` without
  // crashing on missing-key boot validation.
  //
  // Production safety is preserved by the env-schema superRefine above:
  // NODE_ENV=production STILL requires STRIPE_SECRET_KEY (and prevents
  // the empty-string branch from firing in prod).
  // aperture-07x5c: test-only seam. The e2e :3003 webhook server sets a dummy
  // STRIPE_SECRET_KEY (so getStripe() can do local HMAC signature verification)
  // but has no live Stripe account, so the settlement round-trip in
  // solicitarPagamento (checkout.sessions.retrieve) would 500. This flag forces
  // the deterministic fake provider in that case. Hard-guarded to non-prod:
  // the superRefine above rejects the flag when NODE_ENV === 'production', and
  // this NODE_ENV check is the belt to that suspenders.
  const useFakeProviderSeam =
    env.NODE_ENV !== 'production' && env.E2E_FAKE_PAGAMENTO_PROVIDER === '1';
  if (env.STRIPE_SECRET_KEY.length > 0 && !useFakeProviderSeam) {
    const stripeAdapter = new PagamentoProviderStripe({ stripe: getStripe(), diagnosticSecrets: [process.env.STRIPE_SECRET_KEY ?? ""] });
    pagamentoProvider = stripeAdapter;
    checkoutSessionProvider = stripeAdapter;
  } else {
    // Fresh-clone / unconfigured-dev fallback OR the test-only fake-provider
    // seam: deterministic fake. No network, no real Stripe account needed.
    // Drop test-mode keys into .env to flip to the real adapter automatically
    // on next boot.
    const fakeAdapter = new PagamentoProviderFake();
    pagamentoProvider = fakeAdapter;
    checkoutSessionProvider = fakeAdapter;
  }

  // Taxas BC — in-memory seed (8.98% on all eunenem payment types).
  // Default-construction is also seed-backed; passing explicitly for clarity.
  const provedorRegraTaxa = new ProvedorRegraTaxaMemory(REGRAS_TAXA_SEED);
  // Silence the "unused import" complaint if we ever drop REGRAS_TAXA_SEED above.
  void REGRAS_TAXA_SEED;

  // aperture-vvh2j — automated PIX repasse infrastructure.
  //
  // Shared pg-boss instance on the same Postgres (DATABASE_URL). We only
  // CONSTRUCT it here; its lifecycle (start/createQueue/work/stop) is owned
  // by the composition root in server.tsx. The enqueuer adapter rides this
  // exact instance so the transactional enqueue path works.
  const boss = new PgBoss(env.DATABASE_URL);
  const repasseJobEnqueuer = new RepasseJobEnqueuerPgBoss(boss);

  // Transfer rail DI. Mirrors the pagamentoProvider fake-vs-real gate above.
  // 'inter' binds the real Banco Inter PIX adapter (aperture-ju5w2); the env
  // superRefine already guarantees (a) 'inter' is only reachable when
  // NODE_ENV==='production' and (b) every INTER_* credential is present, so
  // staging/dev is STRUCTURALLY unable to fire a real money transfer — the
  // boot guard. cert/key arrive base64-encoded (Infisical) and are decoded to
  // PEM text here; nothing else touches TLS verification.
  let transferenciaProvider: TransferenciaProvider;
  if (env.TRANSFERENCIA_PROVIDER === 'inter') {
    const contaCorrente = env.INTER_CONTA_CORRENTE.trim();
    transferenciaProvider = new TransferenciaProviderInter({
      baseUrl: env.INTER_BASE_URL,
      clientId: env.INTER_CLIENT_ID,
      clientSecret: env.INTER_CLIENT_SECRET,
      scope: env.INTER_SCOPE,
      certPem: Buffer.from(env.INTER_CERT_BASE64, 'base64').toString('utf8'),
      keyPem: Buffer.from(env.INTER_KEY_BASE64, 'base64').toString('utf8'),
      ...(contaCorrente !== '' ? { contaCorrente } : {}),
    });
  } else {
    transferenciaProvider = new TransferenciaProviderFake({
      // aperture-4ifbm — E2E magic-chave outcome selection (fake-only, gated).
      e2eMagicOutcomes: env.EUNENEM_FAKE_E2E_MAGIC === 'true',
    });
  }

  // Checkout routing and reconciliation availability are deliberately
  // separate. The selector chooses NEW checkout behavior, while complete
  // Inter credentials keep the real read adapter alive after a Stripe
  // rollback so an in-flight <=10 minute charge can still settle via webhook
  // or B4's poller. Without this split, the documented rollback path replaces
  // the recovery adapter with a throw stub and strands those charges.
  // `fake` remains an explicit deterministic test rail.
  let pixCobrancaProvider: PixCobrancaProvider;
  if (shouldBindInterCobrancaAdapter(env)) {
    pixCobrancaProvider = new PixCobrancaProviderInter({
      baseUrl: env.INTER_COB_BASE_URL,
      clientId: env.INTER_COB_CLIENT_ID,
      clientSecret: env.INTER_COB_CLIENT_SECRET,
      scope: env.INTER_COB_SCOPE,
      certPem: Buffer.from(env.INTER_COB_CERT_BASE64, 'base64').toString('utf8'),
      keyPem: Buffer.from(env.INTER_COB_KEY_BASE64, 'base64').toString('utf8'),
      pixKey: env.INTER_COB_PIX_KEY,
    });
  } else if (env.COBRANCA_PIX_PROVIDER === 'fake') {
    // aperture-kuw0o + aperture-x6ntl (E2E composition-root findings).
    // The test rail mirrors Inter's production identities so the same fake
    // checkout can pass the REAL B3/B4 repository predicates:
    //   txid = payment UUID without hyphens
    //   e2e  = the same full 32-char identity (no lossy transformation)
    // Payment IDs are already unique/idempotent, so this also removes the
    // old persisted-row collision without inventing a per-boot namespace.
    // Real clock + gated magic keep the QR surface browser-drivable.
    pixCobrancaProvider = new PixCobrancaProviderFake({
      clock: () => new Date(),
      e2eMagicOutcomes: env.EUNENEM_FAKE_E2E_MAGIC === 'true',
      consultarCobrancaSequence:
        env.EUNENEM_FAKE_PIX_AUTOCOMPLETE === 'true' ? [{ status: 'concluida' }] : undefined,
      txidFactory: (input) => input.idPagamento.replaceAll('-', ''),
      e2eIdFactory: (txid) => txid,
    });
  } else {
    pixCobrancaProvider = new PixCobrancaNaoConfigurado();
  }

  // aperture-s7njl — Inter statement (extrato) reader for PIX-in evidence.
  // Incident 07/12: GET /cob kept answering ATIVA for a PAID cob and the
  // reconciler rejected it. Wherever the REAL cob adapter is bound, the
  // reconciler and the admin "Conciliar com extrato" must be able to read the
  // statement, so the banking credential set (INTER_*, extrato.read — the same
  // account the fee reader scans) is required; fake compositions get null and
  // keep the legacy behavior.
  let pixExtratoReader: PixExtratoReader | null = null;
  if (shouldBindInterCobrancaAdapter(env)) {
    const faltando = (
      [
        'INTER_BASE_URL',
        'INTER_CLIENT_ID',
        'INTER_CLIENT_SECRET',
        'INTER_CERT_BASE64',
        'INTER_KEY_BASE64',
      ] as const
    ).filter((chave) => env[chave].trim() === '');
    if (faltando.length > 0) {
      throw new Error(
        `aperture-s7njl: the real Inter cobrança adapter needs the Inter statement reader; missing ${faltando.join(', ')}`,
      );
    }
    const contaCorrente = env.INTER_CONTA_CORRENTE.trim();
    pixExtratoReader = new PixExtratoReaderInter({
      baseUrl: env.INTER_BASE_URL,
      clientId: env.INTER_CLIENT_ID,
      clientSecret: env.INTER_CLIENT_SECRET,
      scope: 'extrato.read',
      certPem: Buffer.from(env.INTER_CERT_BASE64, 'base64').toString('utf8'),
      keyPem: Buffer.from(env.INTER_KEY_BASE64, 'base64').toString('utf8'),
      ...(contaCorrente !== '' ? { contaCorrente } : {}),
    });
  }

  const lifecycleEmailTokens = createLifecycleEmailTokens(env.BETTER_AUTH_SECRET);
  const lifecycleEmailPreferences = new LifecycleEmailPreferencesPostgres(db);
  const emailOrigin = new URL(env.BETTER_AUTH_URL).origin;
  const emailAllowlist = env.LIFECYCLE_EMAIL_ALLOWED_RECIPIENTS?.split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (
    env.LIFECYCLE_EMAIL_ENABLED === 'true' &&
    new URL(emailOrigin).hostname !== 'eunenem.com' &&
    !emailAllowlist?.length &&
    env.LIFECYCLE_EMAIL_ALLOW_ALL_RECIPIENTS !== 'true'
  ) {
    throw new Error(
      'Non-production lifecycle email rollout requires an explicit recipient allowlist or LIFECYCLE_EMAIL_ALLOW_ALL_RECIPIENTS=true',
    );
  }
  const lifecycleEmail = new LifecycleEmailService(
    {
      repository: new LifecycleEmailRepositoryPostgres(db),
      preferences: lifecycleEmailPreferences,
      transport: emailTransport,
      pagamentoRepository,
      livroFinanceiroRepository,
      clock: () => new Date(),
      render: renderLifecycleEmail,
      report: (event, data) => observability.logger.info(event, data),
      links: (userId, tenantId, type, deliveryId) => ({
        preferencesUrl: `${emailOrigin}/email/preferencias?token=${lifecycleEmailTokens.signPreferenceToken({ userId, tenantId })}`,
        unsubscribeUrl: `${emailOrigin}/email/descadastrar?token=${lifecycleEmailTokens.signPreferenceToken({ userId, tenantId, type })}`,
        feedbackUrl: `${emailOrigin}/avaliar-email?token=${lifecycleEmailTokens.signFeedbackToken(deliveryId)}`,
      }),
    },
    {
      enabled: env.LIFECYCLE_EMAIL_ENABLED === 'true',
      launchAt: env.LIFECYCLE_EMAIL_LAUNCH_AT ? new Date(env.LIFECYCLE_EMAIL_LAUNCH_AT) : null,
      origin: emailOrigin,
      allowAllRecipients: env.LIFECYCLE_EMAIL_ALLOW_ALL_RECIPIENTS === 'true',
      ...(emailAllowlist ? { recipientAllowlist: emailAllowlist } : {}),
    },
  );
  const interFeeConfigured = !useFakeProviderSeam && [env.INTER_CLIENT_ID, env.INTER_CLIENT_SECRET,
    env.INTER_CERT_BASE64, env.INTER_KEY_BASE64, env.INTER_CONTA_CORRENTE].every(value => value.trim().length > 0);
  const interFeeReader = interFeeConfigured ? new InterProcessingFeeReader({
    baseUrl: env.INTER_BASE_URL, clientId: env.INTER_CLIENT_ID, clientSecret: env.INTER_CLIENT_SECRET,
    scope: 'extrato.read', contaCorrente: env.INTER_CONTA_CORRENTE,
    certPem: Buffer.from(env.INTER_CERT_BASE64, 'base64').toString('utf8'),
    keyPem: Buffer.from(env.INTER_KEY_BASE64, 'base64').toString('utf8'),
  }) : null;
  const interFeeSync = new InterFeeSync(db, interFeeReader, ID_PLATAFORMA_EUNENEM, () => new Date(), env.PROVIDER_FEES_ENABLED === 'true');
  const providerFeeSync = new ProviderFeeSync(db,
    env.STRIPE_SECRET_KEY.length > 0 && !useFakeProviderSeam
      ? new StripeProcessingFeeReader(getStripe()) : null, ID_PLATAFORMA_EUNENEM, () => new Date(), env.PROVIDER_FEES_ENABLED === 'true');

  return {
    providerFeeSync, interFeeSync, interFeeAccountRef: interFeeReader?.accountRef ?? null,
    lifecycleEmail, lifecycleEmailTokens, lifecycleEmailPreferences,
    lifecyclePaymentFinalized: (payment) => lifecycleEmail.paymentFinalized(payment),
    lifecyclePresenceConfirmed: (idCampanha, idConvidado, nome) => lifecycleEmail.presenceConfirmed(idCampanha, idConvidado, nome),
    contextoCompartilhamentoOnboarding: (usuarioId, idConta, plataformaId) => new CampanhaCompartilhamentoPostgres(db).contextoOnboarding(usuarioId, idConta, plataformaId),
    revogarConvitesPendentesDoMembro: (input, { trx }) => new CampanhaCompartilhamentoPostgres(db).revogarPendentesDoMembro(input.idCampanha, input.idConta, input.idUsuarioAtor, trx),
    consumirConvitesVerificados: (usuarioId, plataformaId) => new CampanhaCompartilhamentoPostgres(db).consumirVerificados(usuarioId, plataformaId),
    enviarConviteCampanha: async (email: string) => {
      await emailTransport.enviar(renderCampaignInviteEmail(email, env.BETTER_AUTH_URL));
    },
    enviarEmailAgradecimento:
      smtpConfigured || (env.NODE_ENV !== 'production' && env.E2E_EMAIL_NOOP === '1')
        ? (message: EmailMessage) => emailTransport.enviar(message)
        : null,
    db,
    auth,
    authService,
    usuarioRepository,
    catalogoRepository,
    catalogoAdminAudit,
    perfilCriadorRepository,
    perfilCampanhaRepository,
    resgatePendenteRepository,
    plataformaRepository,
    campanhaRepository,
    campanhaMembrosRepository,
    campanhaPrivacidadeRepository,
    contribuicaoRepository,
    recebedorRepository,
    eventoRepository,
    conviteRepository,
    listaDeConvidadosRepository,
    pagamentoRepository,
    checkoutOperationRepository,
    pagamentoProvider,
    checkoutSessionProvider,
    pagamentoEventPublisher,
    pixReceiptNotifier,
    pixCobrancaProvider,
    pixExtratoReader,
    cobrancaPixProviderKind: env.COBRANCA_PIX_PROVIDER,
    pixCobrancaDevolucaoRepository,
    stripeRefundOperationRepository,
    livroFinanceiroRepository,
    provedorRegraTaxa,
    observability,
    adminAllowedEmails: parseAdminAllowedEmails(env.ADMIN_ALLOWED_EMAILS),
    clock: () => new Date(),
    // BetterAuth's default cookie name — keep parity with `auth.handler`
    // mounted at /api/auth/* so the same session cookie is recognized
    // whether the request hits the BetterAuth runtime OR the engine's
    // AuthService through our tRPC procedures.
    sessionCookieName: 'better-auth.session_token',
    publicOrigin: env.BETTER_AUTH_URL,
    trustedHopCount: env.TRUSTED_HOP_COUNT,
    logPiiHashSalt: env.LOG_PII_HASH_SALT,
    webhookEventArchive,
    objectStorage,
    serverAnalytics,
    adminTraffic: new AdminTrafficReader(env),
    boss,
    repasseJobEnqueuer,
    transferenciaProvider,
    extratoVerified: env.INTER_EXTRATO_VERIFIED === 'true',
    nfse: parseNfseConfig(env),
    nfseClienteSefin: ({ ambiente, material }) => criarClienteSefin({ hosts: HOSTS_SEFIN[ambiente], material }),
  };
}

export { ID_PLATAFORMA_EUNENEM };
