/**
 * aperture-s7njl — incident 07/12: an Inter cob was PAID (the banking
 * statement carried the credit with our exact txid) while GET /pix/v2/cob
 * kept answering ATIVA with `pix: []`, and the reconciler rejected it.
 *
 * Real boundaries: a loopback fake Inter HTTP server serves OAuth, GET /cob
 * and GET /banking/v2/extrato/completo; the REAL PixCobrancaProviderInter and
 * PixExtratoReaderInter talk to it over HTTP; payments, ledger, audit rows and
 * leases live in real Postgres.
 */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CampanhaRepositoryPostgres } from '../../src/adapters/arrecadacao/campanha-repository.postgres.js';
import { ContribuicaoRepositoryPostgres } from '../../src/adapters/arrecadacao/contribuicao-repository.postgres.js';
import { RecebedorRepositoryPostgres } from '../../src/adapters/arrecadacao/recebedor-repository.postgres.js';
import { PagamentoEventPublisherMemory } from '../../src/adapters/pagamentos/event-publisher.memory.js';
import { LivroFinanceiroRepositoryPostgres } from '../../src/adapters/pagamentos/financeiro/livro-repository.postgres.js';
import type { InterHttpTransport } from '../../src/adapters/pagamentos/inter-http.js';
import { PixCobrancaProviderInter } from '../../src/adapters/pagamentos/pix-cobranca-provider.inter.js';
import { PixExtratoReaderInter } from '../../src/adapters/pagamentos/pix-extrato-reader.inter.js';
import { PagamentoRepositoryPostgres } from '../../src/adapters/pagamentos/repository.postgres.js';
import type { Logger } from '../../src/observability/logger.js';
import { noopTracer } from '../../src/observability/tracer.js';
import { finalizarPagamentoAprovadoComTransacaoVerificada } from '../../src/use-cases/checkout/finalizar-pagamento-aprovado.js';
import { conciliarPagamentosPixComExtrato } from '../../src/use-cases/pagamentos/conciliar-pagamentos-pix-com-extrato.js';
import {
  PIX_EXTRATO_JANELA_RETENTATIVA_MS,
  reconciliarCobrancasPix,
} from '../../src/use-cases/pagamentos/reconciliar-cobrancas-pix.js';
import { makePagamento } from '../helpers/pagamento-repository.conformance.js';
import { seedPagamentoParents } from '../helpers/seed-pagamento-parents.js';
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.js';
import { truncatePagamentosTables } from '../helpers/truncate-pagamentos.js';

// The incident shape: cob created 09:47 BRT, expires 09:57, paid at 09:57.
const CRIADO_EM = new Date('2026-12-07T12:47:00.000Z');
const EXPIRA_EM = new Date('2026-12-07T12:57:00.000Z');
const PAGO_EM_BRT = '2026-12-07 09:56:41';
const PAGO_EM = new Date('2026-12-07T12:56:41.000Z');
const AGORA = new Date('2026-12-07T13:20:00.000Z');
const VALOR_CENTS = 8400; // makePagamento default: 8000 contribution + 400 fee
const ADMIN = { idUsuario: 'admin-user-1', email: 'admin@example.test' };

class RecordingLogger implements Logger {
  readonly records: Array<{ level: string; message: string; attrs?: Record<string, unknown> }> = [];
  info(message: string, attrs?: Record<string, unknown>): void {
    this.records.push({ level: 'info', message, attrs });
  }
  warn(message: string, attrs?: Record<string, unknown>): void {
    this.records.push({ level: 'warn', message, attrs });
  }
  error(message: string, attrs?: Record<string, unknown>): void {
    this.records.push({ level: 'error', message, attrs });
  }
  debug(message: string, attrs?: Record<string, unknown>): void {
    this.records.push({ level: 'debug', message, attrs });
  }
}

// ── fake Inter ────────────────────────────────────────────────────────────
type ExtratoMode = 'ok' | '500' | '429' | 'timeout' | 'malformed';
let server: Server;
let origin: string;
let calls: string[] = [];
let extratoMode: ExtratoMode = 'ok';
let cobStatus = new Map<string, 'ATIVA' | 'REMOVIDA_PELO_PSP'>();
let extratoLinhas: unknown[] = [];
/** When set, the statement is served as these pages instead of extratoLinhas. */
let paginas: unknown[][] | null = null;
/** When set, statement chunks whose dataInicio is on/after this day fail (500). */
let falharBlocoAPartirDe: string | null = null;

function e2eFor(seed: string): string {
  return `E00416968202612071256${seed}`.padEnd(32, '0').slice(0, 32);
}

function creditoLinha(txid: string, e2eId: string, overrides: Record<string, unknown> = {}) {
  return {
    idTransacao: `pix-${e2eId}`,
    dataInclusao: PAGO_EM_BRT,
    dataTransacao: '2026-12-07',
    tipoTransacao: 'PIX',
    tipoOperacao: 'C',
    valor: (VALOR_CENTS / 100).toFixed(2),
    titulo: 'Pix recebido',
    descricao: 'PIX RECEBIDO - Cp :00000000-FULANA DE TAL',
    detalhes: {
      tipoDetalhe: 'DetalhePix',
      txId: txid,
      endToEndId: e2eId,
      nomePagador: 'FULANA DE TAL',
      cpfCnpjPagador: '***.123.456-**',
    },
    ...overrides,
  };
}

function reply(path: string, res: import('node:http').ServerResponse): true {
  calls.push(path);
  const send = (status: number, body: unknown): true => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
    return true;
  };
  if (path.startsWith('/oauth/v2/token')) {
    return send(200, { access_token: 'fixture', token_type: 'Bearer', expires_in: 3600 });
  }
  const cob = /^\/pix\/v2\/cob\/([A-Za-z0-9]+)$/.exec(path);
  if (cob?.[1]) {
    const txid = cob[1];
    const status = cobStatus.get(txid);
    if (!status) return send(404, { title: 'Cobrança não encontrada' });
    // Incident: ATIVA with an empty `pix` array although the money arrived.
    return send(200, {
      txid,
      status,
      calendario: { criacao: CRIADO_EM.toISOString(), expiracao: 600 },
      valor: { original: (VALOR_CENTS / 100).toFixed(2) },
      pixCopiaECola: '00020101021226830014br.gov.bcb.pix2561fixture',
      pix: [],
    });
  }
  if (path.startsWith('/banking/v2/extrato/completo')) {
    switch (extratoMode) {
      case '500':
        return send(500, { title: 'Internal Server Error' });
      case '429':
        return send(429, { title: 'Too Many Requests' });
      case 'malformed':
        return send(200, '<html>gateway</html>');
      case 'timeout':
        setTimeout(() => send(200, { ultimaPagina: true, transacoes: extratoLinhas }), 1_000);
        return true;
      case 'ok':
        return extratoOk(path, send);
    }
  }
  return send(404, {});
}

function extratoOk(path: string, send: (status: number, body: unknown) => true): true {
  const query = new URL(path, origin).searchParams;
  if (paginas) {
    const pagina = Number(query.get('pagina'));
    return send(200, {
      totalPaginas: paginas.length,
      ultimaPagina: pagina === paginas.length - 1,
      transacoes: paginas[pagina] ?? [],
    });
  }
  // Like Inter: only movements booked inside [dataInicio, dataFim].
  const inicio = query.get('dataInicio') ?? '';
  const fim = query.get('dataFim') ?? '';
  if (falharBlocoAPartirDe !== null && inicio >= falharBlocoAPartirDe) {
    return send(500, { title: 'Internal Server Error' });
  }
  return send(200, {
    totalPaginas: 1,
    ultimaPagina: true,
    transacoes: extratoLinhas.filter((linha) => {
      const dia = (linha as { dataTransacao?: unknown }).dataTransacao;
      return typeof dia !== 'string' || (inicio <= dia && dia <= fim);
    }),
  });
}

// Forwards the adapters' requests over real HTTP to the loopback fake. The
// 300ms abort stands in for the production socket timeout.
const transport: InterHttpTransport = async (method, path, headers, body) => {
  const response = await fetch(`${origin}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
    signal: AbortSignal.timeout(300),
  });
  return { statusCode: response.status, body: await response.text() };
};

const credentials = {
  baseUrl: 'https://inter.example.test',
  clientId: 'fixture',
  clientSecret: 'fixture',
  scope: 'cob.read cob.write pix.read',
  certPem: 'fixture',
  keyPem: 'fixture',
};

// ── harness ───────────────────────────────────────────────────────────────
let testDb: TestDatabase;
let repo: PagamentoRepositoryPostgres;

beforeAll(async () => {
  server = createServer((req, res) => reply(req.url ?? '/', res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing loopback address');
  origin = `http://127.0.0.1:${address.port}`;
  testDb = await createTestDatabase();
}, 60_000);

afterAll(async () => {
  await truncatePagamentosTables(testDb.db);
  await testDb.teardown();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
});

beforeEach(async () => {
  await testDb.db.deleteFrom('lancamentos_financeiros').execute();
  await truncatePagamentosTables(testDb.db);
  repo = new PagamentoRepositoryPostgres(testDb.db);
  calls = [];
  extratoMode = 'ok';
  cobStatus = new Map();
  extratoLinhas = [];
  paginas = null;
  falharBlocoAPartirDe = null;
});

function harness(clock: () => Date = () => AGORA, opts: { falhaLivroUmaVez?: boolean } = {}) {
  const logger = new RecordingLogger();
  const events = new PagamentoEventPublisherMemory();
  const recebedorRepository = new RecebedorRepositoryPostgres(testDb.db);
  const livro = new LivroFinanceiroRepositoryPostgres(testDb.db, recebedorRepository);
  // Fault injection AFTER the approval CAS: the finalizer's first ledger read
  // fails once (transient DB error), exactly like a crash between CAS and
  // bookkeeping.
  let falhar = opts.falhaLivroUmaVez === true;
  const livroFinanceiroRepository = new Proxy(livro, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === 'findLancamentosByIdPagamento' && typeof value === 'function') {
        return async (...args: unknown[]) => {
          if (falhar) {
            falhar = false;
            throw new Error('transient ledger failure');
          }
          return value.apply(target, args);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const pixExtratoReader = new PixExtratoReaderInter(
    { ...credentials, scope: 'extrato.read', contaCorrente: '12345678' },
    transport,
    async () => {},
  );
  const shared = {
    pagamentoRepository: repo,
    pagamentoEventPublisher: events,
    contribuicaoRepository: new ContribuicaoRepositoryPostgres(testDb.db),
    campanhaRepository: new CampanhaRepositoryPostgres(testDb.db, recebedorRepository),
    livroFinanceiroRepository,
    clock,
    observability: { logger, tracer: noopTracer() },
    esperar: async () => {},
  };
  return {
    logger,
    events,
    shared,
    reconciliar: () =>
      reconciliarCobrancasPix({
        ...shared,
        pixCobrancaProvider: new PixCobrancaProviderInter(
          { ...credentials, pixKey: 'chave@example.test' },
          transport,
        ),
        pixExtratoReader,
      }),
    conciliar: (idsPagamento: string[]) =>
      conciliarPagamentosPixComExtrato(
        { ...shared, pixExtratoReader },
        { idsPagamento, ator: ADMIN },
      ),
  };
}

async function seedCob(
  criadoEm: Date = CRIADO_EM,
  expiraEm: Date = EXPIRA_EM,
): Promise<{ id: string; txid: string }> {
  const id = randomUUID();
  const txid = id.replaceAll('-', '');
  const pagamento = makePagamento({
    id,
    externalRef: txid,
    expiraEm,
    criadoEm,
    metodo: 'pix',
  });
  await seedPagamentoParents(testDb.db, pagamento);
  await repo.save(pagamento);
  cobStatus.set(txid, 'ATIVA');
  return { id, txid };
}

const extratoCalls = () => calls.filter((path) => path.startsWith('/banking/v2/extrato'));

async function lancamentos(id: string) {
  return testDb.db
    .selectFrom('lancamentos_financeiros')
    .selectAll()
    .where('id_pagamento', '=', id)
    .execute();
}

async function leaseOf(id: string) {
  const row = await testDb.db
    .selectFrom('pagamentos')
    .select('pix_reconciliacao_claimed_until')
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  return row.pix_reconciliacao_claimed_until;
}

// ── reconciler ────────────────────────────────────────────────────────────
describe('reconciler: expired ATIVA cob is checked against the Inter statement', () => {
  it('cob ATIVA + statement credit with our txid → approved with statement evidence', async () => {
    const { id, txid } = await seedCob();
    const e2eId = e2eFor('A1');
    extratoLinhas = [creditoLinha(txid, e2eId)];
    const h = harness();

    await expect(h.reconciliar()).resolves.toEqual({
      claimed: 1,
      approved: 1,
      rejected: 0,
      deferred: 0,
      failed: 0,
    });

    await expect(repo.findById(id)).resolves.toMatchObject({
      status: 'aprovado',
      transacaoExterna: {
        id: e2eId,
        provedor: 'inter',
        status: 'aprovado',
        amountCents: VALOR_CENTS,
        criadaEm: PAGO_EM,
        statusBruto: 'EXTRATO_CREDITO',
      },
      intencao: { e2eExternalRef: e2eId },
    });
    await expect(repo.findConciliacaoExtratoPix(id)).resolves.toEqual({
      idPagamento: id,
      txid,
      e2eId,
      valorCents: VALOR_CENTS,
      creditadoEm: PAGO_EM,
      origem: 'reconciliador',
      statusAnterior: 'pendente',
      atorIdUsuario: null,
      atorEmail: null,
      conciliadoEm: AGORA,
    });
    // Same path as a settled cob: approval event + per-item ledger.
    expect(h.events.getEventosPublicados().map((e) => e.tipo)).toEqual(['payment.approved']);
    expect(await lancamentos(id)).toHaveLength(2);
    expect(extratoCalls()).toHaveLength(1);
    expect(extratoCalls()[0]).toContain('dataInicio=2026-12-07');
    expect(await leaseOf(id)).toBeNull();
  });

  it('no credit in the statement → rejected as ATIVA_EXPIRADA (as before)', async () => {
    const { id, txid } = await seedCob();
    extratoLinhas = [creditoLinha('outrotxid0000000000000000000000', e2eFor('B1'))];
    const h = harness();

    await expect(h.reconciliar()).resolves.toMatchObject({ approved: 0, rejected: 1 });
    await expect(repo.findById(id)).resolves.toMatchObject({
      status: 'rejeitado',
      transacaoExterna: { id: txid, status: 'rejeitado', statusBruto: 'ATIVA_EXPIRADA' },
    });
    await expect(repo.findConciliacaoExtratoPix(id)).resolves.toBeUndefined();
  });

  it('no credit yet, right after expiry → stays pending until the statement had time to book', async () => {
    const { id } = await seedCob();
    const h = harness(() => new Date(EXPIRA_EM.getTime() + 5 * 60 * 1000));

    await expect(h.reconciliar()).resolves.toMatchObject({ deferred: 1, rejected: 0 });
    await expect(repo.findById(id)).resolves.toMatchObject({ status: 'pendente' });
    expect(await leaseOf(id)).toBeNull();
  });

  it.each([
    ['500'],
    ['429'],
    ['timeout'],
    ['malformed'],
  ] as const)('statement %s → stays pending, lease released, retried next run', async (mode) => {
    const { id, txid } = await seedCob();
    extratoMode = mode;
    const h = harness();

    await expect(h.reconciliar()).resolves.toEqual({
      claimed: 1,
      approved: 0,
      rejected: 0,
      deferred: 1,
      failed: 0,
    });
    await expect(repo.findById(id)).resolves.toMatchObject({ status: 'pendente' });
    expect(await leaseOf(id)).toBeNull();
    expect(h.logger.records).toContainEqual(
      expect.objectContaining({
        message: 'pix_cobranca.reconciliation.deferred',
        attrs: { idPagamento: id, reason: 'extrato_extrato_indisponivel' },
      }),
    );

    // Next run: the statement recovered and shows the credit → approved.
    extratoMode = 'ok';
    extratoLinhas = [creditoLinha(txid, e2eFor('C1'))];
    await expect(h.reconciliar()).resolves.toMatchObject({ claimed: 1, approved: 1 });
    await expect(repo.findById(id)).resolves.toMatchObject({ status: 'aprovado' });
  });

  it('statement still unavailable after the bounded retry window → rejected (recoverable) and logged', async () => {
    const { id, txid } = await seedCob();
    extratoMode = '500';
    const depois = new Date(EXPIRA_EM.getTime() + PIX_EXTRATO_JANELA_RETENTATIVA_MS + 60_000);
    const h = harness(() => depois);

    await expect(h.reconciliar()).resolves.toMatchObject({ rejected: 1, deferred: 0 });
    await expect(repo.findById(id)).resolves.toMatchObject({
      status: 'rejeitado',
      transacaoExterna: { id: txid, statusBruto: 'ATIVA_EXPIRADA_EXTRATO_INCONCLUSIVO' },
    });
    expect(h.logger.records).toContainEqual({
      level: 'error',
      message: 'pix_cobranca.reconciliation.rejeitado_extrato_inconclusivo',
      attrs: { idPagamento: id, reason: 'extrato_extrato_indisponivel' },
    });
  });

  it('duplicate statement lines for the same credit → a single approval', async () => {
    const { id, txid } = await seedCob();
    const e2eId = e2eFor('D1');
    extratoLinhas = [creditoLinha(txid, e2eId), creditoLinha(txid, e2eId)];
    const h = harness();

    await expect(h.reconciliar()).resolves.toMatchObject({ approved: 1 });
    expect(h.events.getEventosPublicados()).toHaveLength(1);
    expect(await lancamentos(id)).toHaveLength(2);
    await expect(repo.findConciliacaoExtratoPix(id)).resolves.toMatchObject({ e2eId });
  });

  it('a TARIFA debit carrying the same E2E is a fee, not a refund → still approved', async () => {
    const { id, txid } = await seedCob();
    const e2eId = e2eFor('T1');
    // Real 07/12 shape: Inter books a R$1,50 TARIFA debit with the PIX's E2E.
    extratoLinhas = [
      {
        idTransacao: 'tarifa-1',
        dataInclusao: '2026-12-07 09:56:42.000',
        dataTransacao: '2026-12-07',
        tipoTransacao: 'TARIFA',
        tipoOperacao: 'D',
        valor: '1.50',
        detalhes: { endToEndId: e2eId },
      },
      creditoLinha(txid, e2eId, { dataInclusao: '2026-12-07 09:56:41.000' }),
    ];
    const h = harness();

    await expect(h.reconciliar()).resolves.toMatchObject({ approved: 1, deferred: 0 });
    await expect(repo.findById(id)).resolves.toMatchObject({
      status: 'aprovado',
      transacaoExterna: { id: e2eId, criadaEm: PAGO_EM },
    });
  });

  it('paginated statement → every page is read before deciding', async () => {
    const { id, txid } = await seedCob();
    paginas = [
      [creditoLinha('outro0000000000000000000000000000', e2eFor('P1'))],
      [creditoLinha(txid, e2eFor('P2'))],
    ];
    const h = harness();

    await expect(h.reconciliar()).resolves.toMatchObject({ approved: 1 });
    await expect(repo.findById(id)).resolves.toMatchObject({ status: 'aprovado' });
    expect(extratoCalls().map((path) => new URL(path, origin).searchParams.get('pagina'))).toEqual([
      '0',
      '1',
    ]);
  });

  it('two different credits for one txid, wrong amount, or a related debit → never auto-approved', async () => {
    const ambiguo = await seedCob();
    const divergente = await seedCob();
    const estornado = await seedCob();
    const e2eEstornado = e2eFor('E3');
    extratoLinhas = [
      creditoLinha(ambiguo.txid, e2eFor('E1')),
      creditoLinha(ambiguo.txid, e2eFor('E2')),
      creditoLinha(divergente.txid, e2eFor('E4'), { valor: '1.00' }),
      creditoLinha(estornado.txid, e2eEstornado),
      {
        ...creditoLinha('', e2eEstornado, { tipoOperacao: 'D' }),
        detalhes: { endToEndId: e2eEstornado },
      },
    ];
    const h = harness();

    await expect(h.reconciliar()).resolves.toMatchObject({ claimed: 3, approved: 0, deferred: 3 });
    for (const { id } of [ambiguo, divergente, estornado]) {
      await expect(repo.findById(id)).resolves.toMatchObject({ status: 'pendente' });
    }
    const reasons = h.logger.records
      .filter((r) => r.message === 'pix_cobranca.reconciliation.deferred')
      .map((r) => r.attrs?.reason)
      .sort();
    expect(reasons).toEqual([
      'extrato_credito_ambiguo',
      'extrato_debito_relacionado',
      'extrato_valor_divergente',
    ]);
  });

  it.each([
    [
      'unknown tipoOperacao on our txid',
      (txid: string) => creditoLinha(txid, e2eFor('L1'), { tipoOperacao: '?' }),
    ],
    ['padded txId', (txid: string) => creditoLinha(` ${txid} `, e2eFor('L2'))],
    ['upper-cased txId', (txid: string) => creditoLinha(txid.toUpperCase(), e2eFor('L3'))],
    [
      'non-cent-exact numeric valor (84.004)',
      (txid: string) => creditoLinha(txid, e2eFor('L4'), { valor: 84.004 }),
    ],
    [
      'date-only credit (no time of day)',
      (txid: string) => creditoLinha(txid, e2eFor('L5'), { dataInclusao: undefined }),
    ],
    [
      'PIX credit without txId, same amount, inside the window',
      (_txid: string) => creditoLinha('', e2eFor('L6'), { detalhes: { endToEndId: e2eFor('L6') } }),
    ],
    [
      'row without tipoTransacao carrying our txid',
      (txid: string) => creditoLinha(txid, e2eFor('L7'), { tipoTransacao: undefined }),
    ],
  ])('%s → neither approved nor rejected (stays pending)', async (_caso, linha) => {
    const { id, txid } = await seedCob();
    extratoLinhas = [linha(txid)];
    const h = harness();

    await expect(h.reconciliar()).resolves.toMatchObject({ approved: 0, rejected: 0, deferred: 1 });
    await expect(repo.findById(id)).resolves.toMatchObject({ status: 'pendente' });
  });

  it('exact numeric valor (84) is accepted as 8400 cents', async () => {
    const { id, txid } = await seedCob();
    extratoLinhas = [creditoLinha(txid, e2eFor('M1'), { valor: 84 })];
    await expect(harness().reconciliar()).resolves.toMatchObject({ approved: 1 });
    await expect(repo.findById(id)).resolves.toMatchObject({ status: 'aprovado' });
  });

  it('many expired ATIVA cobs in one run → ONE statement query (Inter 429s bursts)', async () => {
    const [, pago] = [await seedCob(), await seedCob(), await seedCob()];
    extratoLinhas = [creditoLinha(pago?.txid ?? '', e2eFor('F1'))];
    const h = harness();

    await expect(h.reconciliar()).resolves.toMatchObject({
      claimed: 3,
      approved: 1,
      rejected: 2,
    });
    expect(extratoCalls()).toHaveLength(1);
  });

  it('already approved → not claimed again; a later cob CONCLUIDA for the same E2E is a no-op', async () => {
    const { id, txid } = await seedCob();
    const e2eId = e2eFor('G1');
    extratoLinhas = [creditoLinha(txid, e2eId)];
    const h = harness();
    await h.reconciliar();
    calls = [];

    await expect(h.reconciliar()).resolves.toMatchObject({ claimed: 0 });
    expect(calls).toEqual([]);

    // Inter's cob finally reports CONCLUIDA (webhook/GET /cob path).
    await expect(
      finalizarPagamentoAprovadoComTransacaoVerificada(h.shared, {
        idPagamento: id,
        transacao: {
          id: e2eId,
          provedor: 'inter',
          status: 'aprovado',
          amountCents: VALOR_CENTS,
          criadaEm: PAGO_EM,
        },
      }),
    ).resolves.toMatchObject({ pagamento: { status: 'aprovado' } });
    expect(h.events.getEventosPublicados()).toHaveLength(1);
    expect(await lancamentos(id)).toHaveLength(2);
  });
});

// ── admin recovery ("Conciliar com extrato") ──────────────────────────────
describe('Conciliar com extrato: recovery of PIX payments rejected as ATIVA_EXPIRADA', () => {
  async function rejectedByOldReconciler(): Promise<{ id: string; txid: string }> {
    const cob = await seedCob();
    // The incident: the statement did not yet show it (or was not consulted).
    await harness().reconciliar();
    await expect(repo.findById(cob.id)).resolves.toMatchObject({ status: 'rejeitado' });
    calls = [];
    return cob;
  }

  it('rejected + statement credit → approved once, with audit (who/when/E2E)', async () => {
    const { id, txid } = await rejectedByOldReconciler();
    const e2eId = e2eFor('H1');
    extratoLinhas = [creditoLinha(txid, e2eId)];
    const h = harness();

    await expect(h.conciliar([id])).resolves.toEqual([
      { idPagamento: id, resultado: 'aprovado', e2eId, creditadoEm: PAGO_EM },
    ]);
    await expect(repo.findById(id)).resolves.toMatchObject({
      status: 'aprovado',
      transacaoExterna: { id: e2eId, statusBruto: 'EXTRATO_CREDITO' },
      intencao: { e2eExternalRef: e2eId },
    });
    await expect(repo.findConciliacaoExtratoPix(id)).resolves.toEqual({
      idPagamento: id,
      txid,
      e2eId,
      valorCents: VALOR_CENTS,
      creditadoEm: PAGO_EM,
      origem: 'admin',
      statusAnterior: 'rejeitado',
      atorIdUsuario: ADMIN.idUsuario,
      atorEmail: ADMIN.email,
      conciliadoEm: AGORA,
    });
    expect(h.events.getEventosPublicados().map((e) => e.tipo)).toEqual(['payment.approved']);
    expect(await lancamentos(id)).toHaveLength(2);
    expect(extratoCalls()).toHaveLength(1);
  });

  it('repeated click → idempotent (no second event, ledger, audit or statement read)', async () => {
    const { id, txid } = await rejectedByOldReconciler();
    extratoLinhas = [creditoLinha(txid, e2eFor('I1'))];
    const h = harness();
    await h.conciliar([id]);
    calls = [];

    await expect(h.conciliar([id])).resolves.toEqual([
      { idPagamento: id, resultado: 'ja_aprovado' },
    ]);
    expect(h.events.getEventosPublicados()).toHaveLength(1);
    expect(await lancamentos(id)).toHaveLength(2);
    expect(extratoCalls()).toHaveLength(0);
  });

  it('two concurrent clicks → exactly one approval', async () => {
    const { id, txid } = await rejectedByOldReconciler();
    extratoLinhas = [creditoLinha(txid, e2eFor('J1'))];
    const h = harness();

    const results = await Promise.all([h.conciliar([id]), h.conciliar([id])]);
    expect(
      results.flat().every((r) => r.resultado === 'aprovado' || r.resultado === 'ja_aprovado'),
    ).toBe(true);
    expect(h.events.getEventosPublicados()).toHaveLength(1);
    expect(await lancamentos(id)).toHaveLength(2);
  });

  it('bookkeeping fails AFTER the approval CAS → the next click repairs it (no second approval)', async () => {
    const { id, txid } = await rejectedByOldReconciler();
    extratoLinhas = [creditoLinha(txid, e2eFor('N1'))];
    const h = harness(() => AGORA, { falhaLivroUmaVez: true });

    await expect(h.conciliar([id])).resolves.toEqual([{ idPagamento: id, resultado: 'falhou' }]);
    await expect(repo.findById(id)).resolves.toMatchObject({ status: 'aprovado' });
    await expect(repo.findConciliacaoExtratoPix(id)).resolves.toMatchObject({ origem: 'admin' });
    expect(await lancamentos(id)).toHaveLength(0);

    await expect(h.conciliar([id])).resolves.toEqual([
      { idPagamento: id, resultado: 'ja_aprovado' },
    ]);
    expect(await lancamentos(id)).toHaveLength(2);
    expect(h.events.getEventosPublicados()).toHaveLength(1);
  });

  it('weeks later: reads the statement through TODAY and refuses a credit that was later reversed', async () => {
    const { id, txid } = await rejectedByOldReconciler();
    const e2eId = e2eFor('O1');
    extratoLinhas = [
      creditoLinha(txid, e2eId),
      {
        ...creditoLinha('', e2eId, {
          tipoOperacao: 'D',
          dataInclusao: '2026-12-20 10:00:00',
          dataTransacao: '2026-12-20',
        }),
        detalhes: { tipoDetalhe: 'DetalhePix', endToEndId: e2eId },
      },
    ];
    const h = harness(() => new Date('2026-12-28T15:00:00.000Z'));

    await expect(h.conciliar([id])).resolves.toEqual([
      { idPagamento: id, resultado: 'inconclusivo', motivo: 'debito_relacionado' },
    ]);
    await expect(repo.findById(id)).resolves.toMatchObject({ status: 'rejeitado' });
    expect(extratoCalls()).toHaveLength(1);
    expect(extratoCalls()[0]).toContain('dataInicio=2026-12-07');
    expect(extratoCalls()[0]).toContain('dataFim=2026-12-28');
  });

  describe('a case older than 31 days (09/01, recovered on 12/07) is walked in ≤31-day chunks', () => {
    const CRIADO = new Date('2026-09-01T15:00:00.000Z');
    const EXPIRA = new Date('2026-09-01T15:10:00.000Z');
    async function rejeitadoAntigo() {
      const cob = await seedCob(CRIADO, EXPIRA);
      await harness(() => new Date('2026-09-01T16:00:00.000Z')).reconciliar();
      await expect(repo.findById(cob.id)).resolves.toMatchObject({ status: 'rejeitado' });
      calls = [];
      return cob;
    }
    const credito = (txid: string, e2eId: string) =>
      creditoLinha(txid, e2eId, {
        dataInclusao: '2026-09-01 12:05:00',
        dataTransacao: '2026-09-01',
      });
    const ranges = () =>
      extratoCalls().map((path) => {
        const q = new URL(path, origin).searchParams;
        return [q.get('dataInicio'), q.get('dataFim')];
      });

    it('every chunk ≤31 days, contiguous through today; credit in the first → approved', async () => {
      const { id, txid } = await rejeitadoAntigo();
      extratoLinhas = [credito(txid, e2eFor('Q1'))];

      await expect(harness().conciliar([id])).resolves.toMatchObject([{ resultado: 'aprovado' }]);
      expect(ranges()).toEqual([
        ['2026-09-01', '2026-10-01'],
        ['2026-10-02', '2026-11-01'],
        ['2026-11-02', '2026-12-02'],
        ['2026-12-03', '2026-12-07'],
      ]);
    });

    it('a reversal booked in the LAST chunk blocks approval', async () => {
      const { id, txid } = await rejeitadoAntigo();
      const e2eId = e2eFor('Q2');
      extratoLinhas = [
        credito(txid, e2eId),
        {
          ...creditoLinha('', e2eId, {
            tipoOperacao: 'D',
            dataInclusao: '2026-12-05 10:00:00',
            dataTransacao: '2026-12-05',
          }),
          detalhes: { tipoDetalhe: 'DetalhePix', endToEndId: e2eId },
        },
      ];

      await expect(harness().conciliar([id])).resolves.toEqual([
        { idPagamento: id, resultado: 'inconclusivo', motivo: 'debito_relacionado' },
      ]);
      await expect(repo.findById(id)).resolves.toMatchObject({ status: 'rejeitado' });
    });

    it('the LAST chunk failing → inconclusive, even though the credit was already read', async () => {
      const { id, txid } = await rejeitadoAntigo();
      extratoLinhas = [credito(txid, e2eFor('Q3'))];
      falharBlocoAPartirDe = '2026-12-03';

      await expect(harness().conciliar([id])).resolves.toEqual([
        { idPagamento: id, resultado: 'inconclusivo', motivo: 'extrato_indisponivel' },
      ]);
      await expect(repo.findById(id)).resolves.toMatchObject({ status: 'rejeitado' });
      expect(extratoCalls()).toHaveLength(4);
    });
  });

  it('rejected + no credit → stays rejected', async () => {
    const { id } = await rejectedByOldReconciler();
    const h = harness();

    await expect(h.conciliar([id])).resolves.toEqual([
      { idPagamento: id, resultado: 'sem_credito' },
    ]);
    await expect(repo.findById(id)).resolves.toMatchObject({
      status: 'rejeitado',
      transacaoExterna: { statusBruto: 'ATIVA_EXPIRADA' },
    });
    await expect(repo.findConciliacaoExtratoPix(id)).resolves.toBeUndefined();
  });

  it('statement 429 → inconclusive, stays rejected (no guess)', async () => {
    const { id } = await rejectedByOldReconciler();
    extratoMode = '429';
    const h = harness();

    await expect(h.conciliar([id])).resolves.toEqual([
      { idPagamento: id, resultado: 'inconclusivo', motivo: 'extrato_indisponivel' },
    ]);
    await expect(repo.findById(id)).resolves.toMatchObject({ status: 'rejeitado' });
  });

  it('REMOVIDA, pending, unknown ids → not eligible, nothing read from Inter', async () => {
    const removida = await seedCob();
    cobStatus.set(removida.txid, 'REMOVIDA_PELO_PSP');
    await harness().reconciliar();
    const pendente = await seedCob();
    const desconhecido = randomUUID();
    calls = [];

    await expect(harness().conciliar([removida.id, pendente.id, desconhecido])).resolves.toEqual([
      { idPagamento: removida.id, resultado: 'inelegivel', status: 'rejeitado' },
      { idPagamento: pendente.id, resultado: 'inelegivel', status: 'pendente' },
      { idPagamento: desconhecido, resultado: 'nao_encontrado' },
    ]);
    expect(extratoCalls()).toHaveLength(0);
  });

  it('batch of past cases → one paced statement query; each case decided on its own', async () => {
    const pago = await rejectedByOldReconciler();
    const naoPago = await rejectedByOldReconciler();
    extratoLinhas = [creditoLinha(pago.txid, e2eFor('K1'))];
    const h = harness();

    await expect(h.conciliar([pago.id, naoPago.id])).resolves.toEqual([
      expect.objectContaining({ idPagamento: pago.id, resultado: 'aprovado' }),
      { idPagamento: naoPago.id, resultado: 'sem_credito' },
    ]);
    expect(extratoCalls()).toHaveLength(1);
  });
});
