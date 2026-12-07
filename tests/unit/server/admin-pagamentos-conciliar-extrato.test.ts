/**
 * aperture-s7njl — admin.pagamentos.conciliarComExtrato / conciliacaoExtrato.
 *
 * The tRPC layer is a thin wrapper (the use case + real Inter HTTP + real
 * Postgres are covered in tests/integration/pix-extrato-conciliacao.postgres
 * .test.ts). Here we prove what ONLY the router owns:
 *   - the admin allowlist gate;
 *   - the per-payment EuNeném tenant guard runs before any statement read;
 *   - the audit actor is the authenticated session, never request input;
 *   - extra request fields (a forged E2E) cannot become evidence;
 *   - no statement reader bound → PRECONDITION_FAILED, nothing changes.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { ServerDeps } from '../../../apps/eunenem-server/server/auth/setup.js';
import type { TrpcContext } from '../../../apps/eunenem-server/server/trpc/context.js';
import { appRouter } from '../../../apps/eunenem-server/server/trpc/router.js';
import { PagamentoEventPublisherMemory } from '../../../src/adapters/pagamentos/event-publisher.memory.js';
import { LivroFinanceiroRepositoryMemory } from '../../../src/adapters/pagamentos/financeiro/livro-repository.memory.js';
import type {
  MovimentoPixExtrato,
  PixExtratoReader,
} from '../../../src/adapters/pagamentos/pix-extrato-reader.js';
import { PagamentoRepositoryMemory } from '../../../src/adapters/pagamentos/repository.memory.js';
import { ID_PLATAFORMA_EUNENEM } from '../../../src/adapters/plataforma/repository.memory.js';
import type { Pagamento } from '../../../src/domain/pagamentos/entities/pagamento.js';
import { NoopLogger } from '../../../src/observability/noop-logger.js';
import { noopTracer } from '../../../src/observability/tracer.js';
import { ADMIN_TEST_EMAIL, adminAuthOverrides } from '../../helpers/admin-auth.js';
import { makePagamento } from '../../helpers/pagamento-repository.conformance.js';

const CRIADO_EM = new Date('2026-12-07T12:47:00.000Z');
const EXPIRA_EM = new Date('2026-12-07T12:57:00.000Z');
const PAGO_EM = new Date('2026-12-07T12:56:41.000Z');
const AGORA = new Date('2026-12-07T15:00:00.000Z');
const E2E = 'E43394419202612071257YHvYnasGM41';

function buildRig(opts: { reader?: PixExtratoReader | null; admin?: boolean } = {}) {
  const pagamentoRepository = new PagamentoRepositoryMemory();
  const plataformaPorCampanha = new Map<string, string>();
  const movimentos: MovimentoPixExtrato[] = [];
  const listarMovimentosPix = vi.fn(async () => movimentos);
  const reader: PixExtratoReader | null =
    opts.reader === undefined ? { listarMovimentosPix } : opts.reader;
  const deps = {
    campanhaRepository: {
      findById: async (id: string) => {
        const idPlataforma = plataformaPorCampanha.get(id);
        return idPlataforma ? ({ id, idPlataforma } as never) : undefined;
      },
    },
    contribuicaoRepository: { findById: async (id: string) => ({ id }) as never },
    pagamentoRepository,
    pagamentoEventPublisher: new PagamentoEventPublisherMemory(),
    livroFinanceiroRepository: new LivroFinanceiroRepositoryMemory(),
    pixExtratoReader: reader,
    observability: { logger: new NoopLogger(), tracer: noopTracer() },
    clock: () => AGORA,
  } as unknown as ServerDeps;
  const auth = adminAuthOverrides();
  const ctx: TrpcContext = {
    deps: {
      ...deps,
      ...auth.depsOverrides,
      ...(opts.admin === false ? { adminAllowedEmails: new Set(['other@example.com']) } : {}),
    },
    headers: auth.headers,
    resHeaders: new Headers(),
  };
  return {
    caller: appRouter.createCaller(ctx),
    pagamentoRepository,
    plataformaPorCampanha,
    movimentos,
    listarMovimentosPix,
  };
}

async function seedRejeitado(
  rig: ReturnType<typeof buildRig>,
  idPlataforma = ID_PLATAFORMA_EUNENEM,
): Promise<Pagamento> {
  const id = randomUUID();
  const txid = id.replaceAll('-', '');
  const base = makePagamento({
    id,
    externalRef: txid,
    expiraEm: EXPIRA_EM,
    criadoEm: CRIADO_EM,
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
      criadaEm: EXPIRA_EM,
      statusBruto: 'ATIVA_EXPIRADA',
    },
  };
  await rig.pagamentoRepository.save(pagamento);
  rig.plataformaPorCampanha.set(pagamento.intencao.idCampanha, idPlataforma);
  rig.movimentos.push({
    tipoTransacao: 'PIX',
    tipoOperacao: 'C',
    txid,
    e2eId: E2E,
    valorCents: pagamento.intencao.composicaoValoresAggregate.totalPaidCents,
    ocorridoEm: PAGO_EM,
  });
  return pagamento;
}

describe('admin.pagamentos.conciliarComExtrato', () => {
  it('approves from the statement and records the SESSION admin as the actor; forged fields are ignored', async () => {
    const rig = buildRig();
    const pagamento = await seedRejeitado(rig);

    const { resultados } = await rig.caller.admin.pagamentos.conciliarComExtrato({
      idsPagamento: [pagamento.id],
      // A forged request cannot supply evidence or an actor.
      e2eId: 'EFORGEDFORGEDFORGEDFORGEDFORGED1',
      ator: { idUsuario: 'attacker', email: 'attacker@example.com' },
    } as never);

    expect(resultados).toEqual([
      {
        idPagamento: pagamento.id,
        resultado: 'aprovado',
        motivo: null,
        e2eId: E2E,
        creditadoEm: PAGO_EM.toISOString(),
      },
    ]);
    const audit = await rig.pagamentoRepository.findConciliacaoExtratoPix(pagamento.id);
    expect(audit).toMatchObject({
      origem: 'admin',
      e2eId: E2E,
      statusAnterior: 'rejeitado',
      atorEmail: ADMIN_TEST_EMAIL,
      conciliadoEm: AGORA,
    });
    expect(audit?.atorIdUsuario).not.toBe('attacker');

    await expect(
      rig.caller.admin.pagamentos.conciliacaoExtrato({ idPagamento: pagamento.id }),
    ).resolves.toEqual({
      conciliacao: {
        origem: 'admin',
        e2eId: E2E,
        valorCents: pagamento.intencao.composicaoValoresAggregate.totalPaidCents,
        creditadoEm: PAGO_EM.toISOString(),
        statusAnterior: 'rejeitado',
        atorEmail: ADMIN_TEST_EMAIL,
        conciliadoEm: AGORA.toISOString(),
      },
    });

    // Repeated click → idempotent.
    await expect(
      rig.caller.admin.pagamentos.conciliarComExtrato({ idsPagamento: [pagamento.id] }),
    ).resolves.toMatchObject({ resultados: [{ resultado: 'ja_aprovado' }] });
  });

  it('cross-platform and unknown ids are refused before any statement read', async () => {
    const rig = buildRig();
    const foreign = await seedRejeitado(rig, randomUUID());
    const unknown = randomUUID();

    await expect(
      rig.caller.admin.pagamentos.conciliarComExtrato({ idsPagamento: [foreign.id, unknown] }),
    ).resolves.toEqual({
      resultados: [
        {
          idPagamento: foreign.id,
          resultado: 'proibido',
          motivo: null,
          e2eId: null,
          creditadoEm: null,
        },
        {
          idPagamento: unknown,
          resultado: 'nao_encontrado',
          motivo: null,
          e2eId: null,
          creditadoEm: null,
        },
      ],
    });
    expect(rig.listarMovimentosPix).not.toHaveBeenCalled();
    await expect(rig.pagamentoRepository.findById(foreign.id)).resolves.toMatchObject({
      status: 'rejeitado',
    });
  });

  it('non-admin caller → FORBIDDEN', async () => {
    const rig = buildRig({ admin: false });
    const pagamento = await seedRejeitado(rig);
    await expect(
      rig.caller.admin.pagamentos.conciliarComExtrato({ idsPagamento: [pagamento.id] }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(rig.listarMovimentosPix).not.toHaveBeenCalled();
  });

  it('no statement reader bound → PRECONDITION_FAILED, payment unchanged', async () => {
    const rig = buildRig({ reader: null });
    const pagamento = await seedRejeitado(rig);
    await expect(
      rig.caller.admin.pagamentos.conciliarComExtrato({ idsPagamento: [pagamento.id] }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: 'extrato_nao_configurado' });
    await expect(rig.pagamentoRepository.findById(pagamento.id)).resolves.toMatchObject({
      status: 'rejeitado',
    });
  });

  it('batch is capped (300) by the input schema', async () => {
    const rig = buildRig();
    await expect(
      rig.caller.admin.pagamentos.conciliarComExtrato({
        idsPagamento: Array.from({ length: 301 }, () => randomUUID()),
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});
