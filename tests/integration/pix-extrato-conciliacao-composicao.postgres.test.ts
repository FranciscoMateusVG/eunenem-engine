/**
 * aperture-s7njl — composition-root smoke: the "Conciliar com extrato" admin
 * endpoint driven through the deps `buildServerDeps` builds for production
 * (no hand-assembled deps, no transport seam). Proves the real
 * PixExtratoReaderInter is wired with the INTER_* banking credentials: OAuth +
 * extrato/completo go over real mutual TLS to a fake Inter that only accepts
 * the configured client certificate, and the approval lands in real Postgres.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServerDeps, loadEnv } from '../../apps/eunenem-server/server/auth/setup.js';
import type { TrpcContext } from '../../apps/eunenem-server/server/trpc/context.js';
import { appRouter } from '../../apps/eunenem-server/server/trpc/router.js';
import { __resetStripeForTests } from '../../apps/eunenem-server/src/lib/stripe/stripe.js';
import type { Pagamento } from '../../src/domain/pagamentos/entities/pagamento.js';
import { ID_PLATAFORMA_EUNENEM } from '../../src/index.js';
import { ADMIN_TEST_EMAIL, adminAuthOverrides } from '../helpers/admin-auth.js';
import { type FakeInterHttps, startFakeInterHttps } from '../helpers/fake-inter-https.js';
import { makePagamento } from '../helpers/pagamento-repository.conformance.js';
import { seedPagamentoParents } from '../helpers/seed-pagamento-parents.js';
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.js';

const B64 = (s: string) => Buffer.from(s).toString('base64');
const E2E = 'E43394419202612071257YHvYnasGM41';

/** `yyyy-mm-dd HH:mm:ss.000` in Brasília time, as Inter's statement sends it. */
function brt(instant: Date): string {
  return new Date(instant.getTime() - 3 * 60 * 60 * 1000)
    .toISOString()
    .replace('T', ' ')
    .replace('Z', '');
}

let testDb: TestDatabase;
let fake: FakeInterHttps;
let untrust: () => void;
let deps: ReturnType<typeof buildServerDeps>;
const originalStripeKey = process.env.STRIPE_SECRET_KEY;

beforeAll(async () => {
  testDb = await createTestDatabase();
  fake = await startFakeInterHttps();
  untrust = fake.trustServerCertificate();
  process.env.STRIPE_SECRET_KEY = 'sk_live_dummy';
  __resetStripeForTests();
  deps = buildServerDeps(
    loadEnv({
      BETTER_AUTH_SECRET: 'test-secret-min-32-chars-aaaaaaaaaaaaaaaaaaaaaa',
      BETTER_AUTH_URL: 'http://localhost:3001',
      TRUSTED_ORIGINS: 'http://localhost:3001',
      DATABASE_URL: testDb.connectionUri,
      NODE_ENV: 'production',
      LEGACY_SITE_ORIGIN: 'https://eunenem.com',
      STRIPE_PUBLISHABLE_KEY: 'pk_live_dummy',
      STRIPE_SECRET_KEY: 'sk_live_dummy',
      STRIPE_WEBHOOK_SECRET: 'whsec_live_dummy',
      LOG_PII_HASH_SALT: 'live-salt-thirty-two-chars-aaaaaaaaaaaaaaaaaaaa',
      TRUSTED_HOP_COUNT: '1',
      COBRANCA_PIX_PROVIDER: 'inter',
      INTER_COB_BASE_URL: fake.baseUrl,
      INTER_COB_CLIENT_ID: 'cob-cid',
      INTER_COB_CLIENT_SECRET: 'cob-csecret',
      INTER_COB_SCOPE: 'cob.write cob.read pix.read pix.write',
      INTER_COB_CERT_BASE64: B64(fake.clientCertPem),
      INTER_COB_KEY_BASE64: B64(fake.clientKeyPem),
      INTER_COB_PIX_KEY: 'chave-pix-recebimento@eunenem.com',
      INTER_BASE_URL: fake.baseUrl,
      INTER_CLIENT_ID: 'cid',
      INTER_CLIENT_SECRET: 'csecret',
      INTER_SCOPE: 'pagamento-pix.write extrato.read',
      INTER_CERT_BASE64: B64(fake.clientCertPem),
      INTER_KEY_BASE64: B64(fake.clientKeyPem),
      INTER_CONTA_CORRENTE: '12345678',
    } as NodeJS.ProcessEnv),
  );
}, 60_000);

afterAll(async () => {
  await deps?.db.destroy();
  untrust?.();
  await fake?.close();
  await testDb?.teardown();
  if (originalStripeKey === undefined) delete process.env.STRIPE_SECRET_KEY;
  else process.env.STRIPE_SECRET_KEY = originalStripeKey;
  __resetStripeForTests();
});

async function seedRejeitado(): Promise<Pagamento> {
  const id = randomUUID();
  const txid = id.replaceAll('-', '');
  const criadoEm = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const base = makePagamento({
    id,
    externalRef: txid,
    criadoEm,
    expiraEm: new Date(criadoEm.getTime() + 10 * 60 * 1000),
    metodo: 'pix',
  });
  const pagamento: Pagamento = {
    ...base,
    status: 'rejeitado',
    transacaoExterna: {
      id: txid,
      provedor: 'inter',
      status: 'rejeitado',
      amountCents: base.intencao.composicaoValoresAggregate.totalPaidCents,
      criadaEm: new Date(criadoEm.getTime() + 20 * 60 * 1000),
      statusBruto: 'ATIVA_EXPIRADA',
    },
  };
  await seedPagamentoParents(testDb.db, pagamento);
  await (testDb.db as never as import('kysely').Kysely<Record<string, never>>)
    .updateTable('campanhas' as never)
    .set({ id_plataforma: ID_PLATAFORMA_EUNENEM } as never)
    .where('id' as never, '=', pagamento.intencao.idCampanha as never)
    .execute();
  await deps.pagamentoRepository.save(pagamento);
  return pagamento;
}

describe('admin.pagamentos.conciliarComExtrato through buildServerDeps (production wiring)', () => {
  it('reads the real statement over mTLS with the INTER_* credentials and approves', async () => {
    const pagamento = await seedRejeitado();
    const txid = pagamento.intencao.externalRef ?? '';
    const pagoEm = new Date(pagamento.criadoEm.getTime() + 9 * 60 * 1000);
    fake.extratoTransacoes = [
      {
        dataInclusao: brt(pagoEm),
        dataTransacao: brt(pagoEm).slice(0, 10),
        tipoTransacao: 'PIX',
        tipoOperacao: 'C',
        valor: (pagamento.intencao.composicaoValoresAggregate.totalPaidCents / 100).toFixed(2),
        detalhes: { tipoDetalhe: 'DetalhePix', txId: txid, endToEndId: E2E },
      },
    ];
    const auth = adminAuthOverrides();
    const ctx: TrpcContext = {
      deps: { ...deps, ...auth.depsOverrides },
      headers: auth.headers,
      resHeaders: new Headers(),
    };

    const { resultados } = await appRouter
      .createCaller(ctx)
      .admin.pagamentos.conciliarComExtrato({ idsPagamento: [pagamento.id] });

    expect(resultados).toEqual([
      {
        idPagamento: pagamento.id,
        resultado: 'aprovado',
        motivo: null,
        e2eId: E2E,
        creditadoEm: pagoEm.toISOString(),
      },
    ]);
    await expect(deps.pagamentoRepository.findById(pagamento.id)).resolves.toMatchObject({
      status: 'aprovado',
      transacaoExterna: { id: E2E, statusBruto: 'EXTRATO_CREDITO' },
    });
    await expect(
      deps.pagamentoRepository.findConciliacaoExtratoPix(pagamento.id),
    ).resolves.toMatchObject({ origem: 'admin', atorEmail: ADMIN_TEST_EMAIL, e2eId: E2E });

    // The wired reader authenticated with the banking credential's client
    // certificate and hit the statement endpoint (and nothing else).
    expect(fake.requests.map((r) => [r.method, r.path.split('?')[0], r.clientCn])).toEqual([
      ['POST', '/oauth/v2/token', 'eunenem-inter-client'],
      ['GET', '/banking/v2/extrato/completo', 'eunenem-inter-client'],
    ]);
  });
});
