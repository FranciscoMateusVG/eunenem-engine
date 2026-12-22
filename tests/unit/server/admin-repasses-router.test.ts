/**
 * Tests for aperture-riywh — admin.repasses tRPC router.
 *
 * Covers:
 *   (A) admin.repasses.list — cursor pagination + status filter + tenant
 *   (B) admin.repasses.aprovar — happy + idempotent + typed error mapping
 *   (C) admin.repasses.show — drill-down + null cases
 *   (D) LivroFinanceiroRepository memory adapter port methods:
 *       findRepassesPaginated + findLancamentosByIdRepasse
 */

import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ServerDeps } from '../../../apps/eunenem-server/server/auth/setup.js';
import type { TrpcContext } from '../../../apps/eunenem-server/server/trpc/context.js';
import { appRouter } from '../../../apps/eunenem-server/server/trpc/router.js';
import { CampanhaRepositoryMemory } from '../../../src/adapters/arrecadacao/campanha-repository.memory.js';
import { ContribuicaoRepositoryMemory } from '../../../src/adapters/arrecadacao/contribuicao-repository.memory.js';
import { RecebedorRepositoryMemory } from '../../../src/adapters/arrecadacao/recebedor-repository.memory.js';
import { LivroFinanceiroRepositoryMemory } from '../../../src/adapters/pagamentos/financeiro/livro-repository.memory.js';
import { PagamentoRepositoryMemory } from '../../../src/adapters/pagamentos/repository.memory.js';
import {
  ID_PLATAFORMA_EUCASEI,
  ID_PLATAFORMA_EUNENEM,
} from '../../../src/adapters/plataforma/repository.memory.js';
import { criarRecebedorInicial } from '../../../src/domain/arrecadacao/entities/recebedor.js';
import { NoopLogger } from '../../../src/observability/noop-logger.js';
import { noopTracer } from '../../../src/observability/tracer.js';
import { gerarTransferReferencia } from '../../../src/use-cases/pagamentos/financeiro/aprovar-repasse-recebedor.js';
import { adminAuthOverrides } from '../../helpers/admin-auth.js';
import { makePagamento as makePagamentoBase } from '../../helpers/pagamento-repository.conformance.js';

interface TestRig {
  caller: ReturnType<typeof appRouter.createCaller>;
  deps: ServerDeps;
  pagamentoRepository: PagamentoRepositoryMemory;
  livroFinanceiroRepository: LivroFinanceiroRepositoryMemory;
  campanhaRepository: CampanhaRepositoryMemory;
  recebedorRepository: RecebedorRepositoryMemory;
  idCampanha: string;
  idContribuicao: string;
  clock: () => Date;
  enqueued: { executar: string[]; confirmar: Array<{ id: string; delay: number }> };
}

const T0 = new Date('2026-06-04T10:00:00.000Z');
const T1 = new Date('2026-06-04T11:00:00.000Z');

function makePagamento(args: {
  id: string;
  idContribuicao: string;
  status?: 'pendente' | 'processing' | 'aprovado' | 'rejeitado' | 'estornado';
  criadoEm?: Date;
  contribuinteNome?: string | null;
}) {
  const contribuinte = args.contribuinteNome
    ? { nome: args.contribuinteNome, email: 'x@y.com' }
    : null;
  return makePagamentoBase({
    id: args.id,
    idContribuicao: args.idContribuicao,
    status: (args.status ?? 'aprovado') as never,
    criadoEm: args.criadoEm ?? T0,
    contribuinte: contribuinte as never,
  });
}

function makeLancamento(args: {
  id?: string;
  idPagamento: string;
  idContribuicao: string;
  idCampanha?: string;
  amountCents?: number;
  idRepasse?: string | null;
}) {
  return {
    id: (args.id ?? randomUUID()) as never,
    idPagamento: args.idPagamento as never,
    idContribuicao: args.idContribuicao as never,
    idCampanha: (args.idCampanha ?? null) as never,
    tipo: 'credito_saldo_recebedor' as never,
    amountCents: (args.amountCents ?? 4500) as never,
    criadoEm: T0,
    transferidoEm: null,
    canceladoEm: null,
    idRepasse: (args.idRepasse ?? null) as never,
  } as never;
}

async function buildRig(): Promise<TestRig> {
  const observability = { logger: new NoopLogger(), tracer: noopTracer() };
  const clock = () => T1;

  const recebedorRepository = new RecebedorRepositoryMemory();
  const campanhaRepository = new CampanhaRepositoryMemory(recebedorRepository);
  const contribuicaoRepository = new ContribuicaoRepositoryMemory();
  const pagamentoRepository = new PagamentoRepositoryMemory();
  const livroFinanceiroRepository = new LivroFinanceiroRepositoryMemory(recebedorRepository);

  // aperture-vvh2j — spy enqueuer: the pix aprovar path enqueues the executar
  // job transactionally. Records calls so tests can assert enqueue behavior.
  const enqueued = {
    executar: [] as string[],
    confirmar: [] as Array<{ id: string; delay: number }>,
  };
  const repasseJobEnqueuer = {
    async enqueueExecutar(data: { idRepasse: string }) {
      enqueued.executar.push(data.idRepasse);
    },
    async enqueueConfirmar(data: { idRepasse: string }, delaySeconds: number) {
      enqueued.confirmar.push({ id: data.idRepasse, delay: delaySeconds });
    },
  };

  const idCampanha = randomUUID();
  await campanhaRepository.save({
    id: idCampanha as never,
    idPlataforma: ID_PLATAFORMA_EUNENEM as never,
    idsAdministradores: [],
    titulo: 'Chá Bia & Léo',
    opcoes: [],
    idRecebedor: null,
    dadosRecebedor: {
      metodo: 'pix',
      nomeTitular: 'Bia Silva',
      cpfTitular: '52998224725',
      tipoChavePix: 'email',
      chavePix: 'bia@example.com',
    } as never,
    criadaEm: T0,
  } as never);

  // Save an active recebedor row so findAtivoByCampanhaId returns it.
  const recebedor = criarRecebedorInicial({
    id: randomUUID() as never,
    idCampanha: idCampanha as never,
    dadosRecebedor: {
      metodo: 'pix',
      nomeTitular: 'Bia Silva',
      cpfTitular: '52998224725',
      tipoChavePix: 'email',
      chavePix: 'bia@example.com',
    } as never,
    criadaEm: T0,
  });
  await recebedorRepository.save(recebedor);

  const idContribuicao = randomUUID();
  await contribuicaoRepository.save({
    id: idContribuicao as never,
    idCampanha: idCampanha as never,
    idOpcaoContribuicao: randomUUID() as never,
    nome: 'Berço',
    valor: 4500 as never,
    imagemUrl: null,
    grupo: null,
    criadaEm: T0,
  } as never);

  const deps = {
    db: {} as never,
    auth: {} as never,
    authService: {} as never,
    usuarioRepository: {} as never,
    plataformaRepository: {} as never,
    campanhaRepository,
    contribuicaoRepository,
    recebedorRepository,
    pagamentoRepository,
    pagamentoProvider: {} as never,
    checkoutSessionProvider: {} as never,
    pagamentoEventPublisher: {} as never,
    livroFinanceiroRepository,
    repasseJobEnqueuer: repasseJobEnqueuer as never,
    provedorRegraTaxa: {} as never,
    observability,
    clock,
    sessionCookieName: 'better-auth.session_token',
    publicOrigin: 'http://localhost:3001',
    trustedHopCount: 0,
    logPiiHashSalt: 'test-salt-thirty-two-chars-aaaaaaaaaaa',
    webhookEventArchive: {} as never,
  } as unknown as ServerDeps;

  const adminAuth = adminAuthOverrides();
  const ctx: TrpcContext = {
    deps: { ...deps, ...adminAuth.depsOverrides },
    headers: adminAuth.headers,
    resHeaders: new Headers(),
  };

  return {
    caller: appRouter.createCaller(ctx),
    deps: ctx.deps,
    pagamentoRepository,
    livroFinanceiroRepository,
    campanhaRepository,
    recebedorRepository,
    idCampanha,
    idContribuicao,
    clock,
    enqueued,
  };
}

async function seedPendingRepasse(rig: TestRig): Promise<{
  idRepasse: string;
  idsLancamentos: string[];
}> {
  const idPagamento = randomUUID();
  await rig.pagamentoRepository.save(
    makePagamento({
      id: idPagamento,
      idContribuicao: rig.idContribuicao,
      contribuinteNome: 'Tia Carmen',
    }),
  );
  const l1 = makeLancamento({
    idPagamento,
    idContribuicao: rig.idContribuicao,
    idCampanha: rig.idCampanha,
    amountCents: 3000,
  });
  const l2 = makeLancamento({
    idPagamento,
    idContribuicao: rig.idContribuicao,
    idCampanha: rig.idCampanha,
    amountCents: 1500,
  });
  await rig.livroFinanceiroRepository.saveLancamentos([l1, l2]);

  const idRepasse = randomUUID();
  await rig.livroFinanceiroRepository.solicitarRepasseTransaction({
    idCampanha: rig.idCampanha as never,
    idRepasse: idRepasse as never,
    solicitadoEm: T0,
    now: T0,
  });

  return {
    idRepasse,
    idsLancamentos: [String(l1.id), String(l2.id)],
  };
}

// ────────────────────────────────────────────────────────────────────
//  (A) admin.repasses.list
// ────────────────────────────────────────────────────────────────────

describe('admin.repasses.list (aperture-riywh)', () => {
  let rig: TestRig;
  beforeEach(async () => {
    rig = await buildRig();
  });

  it('returns pending repasses with enriched campanha + recebedor + numLancamentos', async () => {
    const { idRepasse } = await seedPendingRepasse(rig);

    const result = await rig.caller.admin.repasses.list({
      statusFilter: 'solicitado',
      cursor: null,
      limit: 20,
    });

    expect(result.totalCount).toBe(1);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.idRepasse).toBe(idRepasse);
    expect(result.rows[0]?.campanhaTitulo).toBe('Chá Bia & Léo');
    expect(result.rows[0]?.recebedorNome).toBe('Bia Silva');
    expect(result.rows[0]?.amountCents).toBe(4500);
    expect(result.rows[0]?.numLancamentos).toBe(2);
    expect(result.rows[0]?.status).toBe('solicitado');
    expect(result.rows[0]?.aprovadoEm).toBeNull();
    expect(result.rows[0]).not.toHaveProperty('destination');
    expect(result.nextCursor).toBeNull();
  });

  it('two pending repasses of the same campanha are two rows, each with its own total', async () => {
    const primeiro = await seedPendingRepasse(rig);
    const segundo = await seedPendingRepasse(rig);

    const result = await rig.caller.admin.repasses.list({
      statusFilter: 'solicitado',
      cursor: null,
      limit: 20,
    });

    expect(result.totalCount).toBe(2);
    expect(result.rows.map((r) => r.idRepasse).sort()).toEqual(
      [primeiro.idRepasse, segundo.idRepasse].sort(),
    );
    for (const row of result.rows) {
      expect(row).toMatchObject({
        idCampanha: rig.idCampanha,
        amountCents: 4500,
        numLancamentos: 2,
      });
    }
  });

  it('excludes aprovado repasses by default (statusFilter=solicitado)', async () => {
    const { idRepasse } = await seedPendingRepasse(rig);
    await rig.livroFinanceiroRepository.aprovarRepasseTransaction({
      idRepasse: idRepasse as never,
      aprovadoEm: T1,
      bankTransferRef: null,
    });

    const result = await rig.caller.admin.repasses.list({
      statusFilter: 'solicitado',
      cursor: null,
      limit: 20,
    });
    expect(result.totalCount).toBe(0);
    expect(result.rows).toHaveLength(0);
  });

  it('returns aprovado repasses when statusFilter=aprovado', async () => {
    const { idRepasse } = await seedPendingRepasse(rig);
    await rig.livroFinanceiroRepository.aprovarRepasseTransaction({
      idRepasse: idRepasse as never,
      aprovadoEm: T1,
      bankTransferRef: 'PIX-AB12',
    });

    const result = await rig.caller.admin.repasses.list({
      statusFilter: 'aprovado',
      cursor: null,
      limit: 20,
    });
    expect(result.totalCount).toBe(1);
    expect(result.rows[0]?.status).toBe('aprovado');
    expect(result.rows[0]?.aprovadoEm).toBe(T1.toISOString());
    expect(result.rows[0]?.bankTransferRef).toBe('PIX-AB12');
  });
});

// ────────────────────────────────────────────────────────────────────
//  (B) admin.repasses.aprovar
// ────────────────────────────────────────────────────────────────────

describe('admin.repasses.aprovar (aperture-riywh)', () => {
  let rig: TestRig;
  beforeEach(async () => {
    rig = await buildRig();
  });

  // aperture-vvh2j — the rig recebedor is pix, so aprovar takes the AUTOMATED
  // path: it does NOT stamp transferido_em at approval or bank acceptance,
  // and it enqueues the executar job transactionally. The manual/conta
  // stamp-at-approval + bankTransferRef idempotency is covered separately.
  it('approves a pix repasse without stamping transferidoEm, and enqueues executar once', async () => {
    const { idRepasse, idsLancamentos } = await seedPendingRepasse(rig);

    const result = await rig.caller.admin.repasses.aprovar({
      idRepasse,
      bankTransferRef: null,
    });

    expect(result.idRepasse).toBe(idRepasse);
    // pix: approval is not bank settlement, so it stamps nothing.
    expect(result.numLancamentosTransferidos).toBe(0);

    const refetched = await rig.livroFinanceiroRepository.findLancamentosByIds(
      idsLancamentos as never,
    );
    for (const l of refetched) {
      expect(l.transferidoEm).toBeNull();
    }

    // The executar job was enqueued exactly once, transactionally.
    expect(rig.enqueued.executar).toEqual([idRepasse]);

    // The repasse is aprovado and carries the stable transfer reference.
    const repasse = await rig.livroFinanceiroRepository.findRepasseById(idRepasse as never);
    expect(repasse?.status).toBe('aprovado');
    expect(repasse?.transferReferencia).not.toBeNull();
  });

  it('is idempotent on re-approval (pix): no double enqueue', async () => {
    const { idRepasse } = await seedPendingRepasse(rig);
    await rig.caller.admin.repasses.aprovar({ idRepasse, bankTransferRef: null });
    const second = await rig.caller.admin.repasses.aprovar({ idRepasse, bankTransferRef: null });
    expect(second.numLancamentosTransferidos).toBe(0);
    // Second approve is a no-op — the job is NOT enqueued twice.
    expect(rig.enqueued.executar).toEqual([idRepasse]);
  });

  it('pix re-approval without a reference stays idempotent (referencia is the key)', async () => {
    const { idRepasse } = await seedPendingRepasse(rig);
    await rig.caller.admin.repasses.aprovar({ idRepasse, bankTransferRef: null });
    const second = await rig.caller.admin.repasses.aprovar({ idRepasse, bankTransferRef: null });
    expect(second.numLancamentosTransferidos).toBe(0);
    expect(rig.enqueued.executar).toEqual([idRepasse]);
  });

  it('a recorded bank reference means the operator paid by hand: no automatic PIX on top (aperture-mno2s)', async () => {
    const { idRepasse } = await seedPendingRepasse(rig);
    const result = await rig.caller.admin.repasses.aprovar({
      idRepasse,
      bankTransferRef: 'E2E-PAGO-A-MAO',
    });
    expect(rig.enqueued.executar).toEqual([]);
    expect(result.numLancamentosTransferidos).toBeGreaterThan(0);
  });

  it('throws NOT_FOUND when the repasse does not exist', async () => {
    await expect(
      rig.caller.admin.repasses.aprovar({
        idRepasse: randomUUID(),
        bankTransferRef: null,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

// ────────────────────────────────────────────────────────────────────
//  (C) admin.repasses.show
// ────────────────────────────────────────────────────────────────────

describe('admin.repasses.show (aperture-riywh)', () => {
  let rig: TestRig;
  beforeEach(async () => {
    rig = await buildRig();
  });

  it('returns the repasse + linked lançamentos with contribuinte attribution', async () => {
    const { idRepasse } = await seedPendingRepasse(rig);

    const result = await rig.caller.admin.repasses.show({ idRepasse });
    expect(result.repasse).not.toBeNull();
    expect(result.repasse?.idRepasse).toBe(idRepasse);
    expect(result.repasse?.amountCents).toBe(4500);
    expect(result.repasse?.destination).toEqual({
      method: 'pix',
      receiverId: expect.any(String),
      holderName: 'Bia Silva',
      holderCpfMasked: '***.***.***-25',
      keyType: 'email',
      keyDisplay: 'bia@example.com',
    });
    expect(JSON.stringify(result.repasse?.destination)).not.toContain('52998224725');
    expect(result.repasse?.lancamentos).toHaveLength(2);
    for (const l of result.repasse?.lancamentos ?? []) {
      expect(l.contribuinteNome).toBe('Tia Carmen');
    }
  });

  it('projects only the active saved bank-account variant on guarded detail', async () => {
    const active = await rig.recebedorRepository.findAtivoByCampanhaId(rig.idCampanha as never);
    expect(active).toBeDefined();
    if (!active) return;
    await rig.recebedorRepository.save({ ...active, isActive: false });
    await rig.recebedorRepository.save(
      criarRecebedorInicial({
        id: randomUUID() as never,
        idCampanha: rig.idCampanha as never,
        dadosRecebedor: {
          metodo: 'conta',
          nomeTitular: 'Bia Silva',
          cpfTitular: '52998224725',
          celularTitular: '5511999999999',
          codigoBanco: '001',
          agencia: '1234',
          agenciaDigito: '5',
          conta: '98765',
          contaDigito: '4',
          tipoConta: 'cc',
        },
        criadaEm: T1,
      }),
    );
    const { idRepasse } = await seedPendingRepasse(rig);

    const result = await rig.caller.admin.repasses.show({ idRepasse });

    expect(result.repasse?.destination).toEqual({
      method: 'conta',
      receiverId: expect.any(String),
      holderName: 'Bia Silva',
      holderCpfMasked: '***.***.***-25',
      bankCode: '001',
      agency: '1234',
      agencyDigit: '5',
      account: '98765',
      accountDigit: '4',
      accountType: 'cc',
    });
    expect(JSON.stringify(result.repasse?.destination)).not.toContain('52998224725');
    expect(result.repasse?.destination).not.toHaveProperty('keyDisplay');
  });

  it('never reveals a full CPF when the saved PIX key itself is a CPF', async () => {
    const active = await rig.recebedorRepository.findAtivoByCampanhaId(rig.idCampanha as never);
    expect(active).toBeDefined();
    if (!active) return;
    await rig.recebedorRepository.save({ ...active, isActive: false });
    await rig.recebedorRepository.save(
      criarRecebedorInicial({
        id: randomUUID() as never,
        idCampanha: rig.idCampanha as never,
        dadosRecebedor: {
          metodo: 'pix',
          nomeTitular: 'Bia Silva',
          cpfTitular: '52998224725',
          tipoChavePix: 'cpf',
          chavePix: '52998224725',
        },
        criadaEm: T1,
      }),
    );
    const { idRepasse } = await seedPendingRepasse(rig);

    const result = await rig.caller.admin.repasses.show({ idRepasse });

    expect(result.repasse?.destination).toMatchObject({
      method: 'pix',
      holderCpfMasked: '***.***.***-25',
      keyType: 'cpf',
      keyDisplay: '***.***.***-25',
    });
    expect(JSON.stringify(result.repasse?.destination)).not.toContain('52998224725');
  });

  it('returns an explicit null destination when no active receiver exists', async () => {
    const active = await rig.recebedorRepository.findAtivoByCampanhaId(rig.idCampanha as never);
    expect(active).toBeDefined();
    if (!active) return;
    await rig.recebedorRepository.save({ ...active, isActive: false });
    const { idRepasse } = await seedPendingRepasse(rig);

    const result = await rig.caller.admin.repasses.show({ idRepasse });

    expect(result.repasse?.destination).toBeNull();
  });

  it('projects the terminal bank handoff and blocks every existing payout mutation', async () => {
    const { idRepasse, idsLancamentos } = await seedPendingRepasse(rig);
    await rig.livroFinanceiroRepository.aprovarRepassePixTransaction(
      {
        idRepasse: idRepasse as never,
        aprovadoEm: T1,
        transferReferencia: gerarTransferReferencia(idRepasse as never),
      },
      async () => {},
    );
    const started = await rig.livroFinanceiroRepository.iniciarTransferenciaTransaction({
      idRepasse: idRepasse as never,
      requestSummary: 'bank-handoff',
      agora: T1,
    });
    await rig.livroFinanceiroRepository.finalizarTentativaTransferencia({
      idRepasse: idRepasse as never,
      attemptId: started.attemptId,
      resultado: {
        tipo: 'enviado_ao_banco',
        codigoSolicitacao: 'inter-accepted-receipt',
      },
      agora: T1,
    });

    const shown = await rig.caller.admin.repasses.show({ idRepasse });
    expect(shown.repasse).toMatchObject({
      status: 'enviado_ao_banco',
      interCodigoSolicitacao: 'inter-accepted-receipt',
      enviadoAoBancoEm: T1.toISOString(),
    });

    await expect(rig.caller.admin.repasses.retry({ idRepasse })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await expect(rig.caller.admin.repasses.cancelar({ idRepasse })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await expect(
      rig.caller.admin.repasses.resolverManualPago({
        motivo: 'Conferido no extrato sintético',
        idRepasse,
        codigoSolicitacao: 'different-receipt',
      }),
    ).resolves.toMatchObject({ status: 'enviado_ao_banco' });
    await expect(
      rig.caller.admin.repasses.resolverManualFalhou({ idRepasse }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    const linked = await rig.livroFinanceiroRepository.findLancamentosByIds(
      idsLancamentos as never,
    );
    expect(linked.every((entry) => entry.transferidoEm === null)).toBe(true);
    expect((await rig.livroFinanceiroRepository.findRepasseById(idRepasse as never))?.status).toBe(
      'enviado_ao_banco',
    );
  });

  it('returns null for an unknown idRepasse', async () => {
    const result = await rig.caller.admin.repasses.show({ idRepasse: randomUUID() });
    expect(result.repasse).toBeNull();
  });

  it('returns the sanitized durable provider diagnosis on the existing authorized detail', async () => {
    const { idRepasse } = await seedPendingRepasse(rig);
    await rig.livroFinanceiroRepository.aprovarRepassePixTransaction(
      {
        idRepasse: idRepasse as never,
        aprovadoEm: T1,
        transferReferencia: gerarTransferReferencia(idRepasse as never),
      },
      async () => {},
    );
    const started = await rig.livroFinanceiroRepository.iniciarTransferenciaTransaction({
      idRepasse: idRepasse as never,
      requestSummary: 'valor:4500;tipo_chave:email',
      agora: T1,
    });
    const privateBody = JSON.stringify({
      title: 'Dados inválidos.',
      detail: '<script>must remain text</script>',
    });
    await rig.livroFinanceiroRepository.finalizarTentativaTransferencia({
      idRepasse: idRepasse as never,
      attemptId: started.attemptId,
      resultado: {
        tipo: 'falhou',
        erro: 'HTTP_422',
        observation: {
          operation: 'pagar_pix',
          responseClass: 'validation_rejection',
          httpStatus: 422,
          providerRequestId: 'req-safe-422',
          diagnosticCode: 'invalid_pix_key',
          diagnosticField: 'pix_key',
          diagnosticReason: 'invalid_format',
          durationMs: 81,
          privateProviderError: { body: privateBody, truncated: false },
        },
      },
      agora: T1,
    });

    const result = await rig.caller.admin.repasses.show({ idRepasse });
    expect(result.repasse?.attempts).toEqual([
      expect.objectContaining({
        operation: 'pagar_pix',
        httpStatus: 422,
        providerRequestId: 'req-safe-422',
        responseClass: 'validation_rejection',
        diagnosticCode: 'invalid_pix_key',
        diagnosticField: 'pix_key',
        diagnosticReason: 'invalid_format',
        durationMs: 81,
        stateBefore: 'aprovado',
        stateAfter: 'falhou',
        providerErrorBodyPrivate: privateBody,
        providerErrorBodyTruncated: false,
      }),
    ]);
  });

  it('denies the private attempt detail to an unauthenticated caller', async () => {
    const { idRepasse } = await seedPendingRepasse(rig);
    const anonymous = appRouter.createCaller({
      deps: rig.deps,
      headers: new Headers(),
      resHeaders: new Headers(),
    });

    await expect(anonymous.admin.repasses.show({ idRepasse })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  it('returns null when the campanha belongs to a different plataforma (defensive)', async () => {
    // Hijack the campanha to ID_PLATAFORMA_EUCASEI after seeding the repasse.
    const { idRepasse } = await seedPendingRepasse(rig);
    const c = await rig.campanhaRepository.findById(rig.idCampanha as never);
    expect(c).toBeDefined();
    if (!c) return;
    await rig.campanhaRepository.save({
      ...c,
      idPlataforma: ID_PLATAFORMA_EUCASEI,
    } as never);

    const result = await rig.caller.admin.repasses.show({ idRepasse });
    expect(result.repasse).toBeNull();
  });
});

// ────────────────────────────────────────────────────────────────────
//  (E) admin.repasses.resolverManualPago / resolverManualFalhou (aperture-477nz)
// ────────────────────────────────────────────────────────────────────

const CANDIDATO_CODIGO = 'inter_codigo_manual_abc';

/**
 * Drive a repasse all the way to `verificando` + `needsManualResolution`, with
 * one persisted search candidate (chave masked) — the ONLY state from which the
 * manual-resolution mutations are legal.
 */
async function seedVerificandoFlagged(rig: TestRig): Promise<{
  idRepasse: string;
  idsLancamentos: string[];
}> {
  const { idRepasse, idsLancamentos } = await seedPendingRepasse(rig);
  const repo = rig.livroFinanceiroRepository;
  await repo.aprovarRepassePixTransaction(
    {
      idRepasse: idRepasse as never,
      aprovadoEm: T1,
      transferReferencia: gerarTransferReferencia(idRepasse as never),
    },
    async () => {},
  );
  const iniciado = await repo.iniciarTransferenciaTransaction({
    idRepasse: idRepasse as never,
    requestSummary: 'seed',
    agora: T1,
  });
  await repo.finalizarTentativaTransferencia({
    idRepasse: idRepasse as never,
    attemptId: iniciado.attemptId,
    resultado: { tipo: 'verificando', codigoSolicitacao: null },
    agora: T1,
  });
  await repo.flagNeedsManualResolutionTransaction({
    idRepasse: idRepasse as never,
    candidatos: [
      {
        codigoSolicitacao: CANDIDATO_CODIGO,
        valorCents: 4500,
        dataMovimento: '2026-06-04',
        chaveMascarada: 'b***om',
        descricaoPix: null,
      },
    ],
    agora: T1,
  });
  return { idRepasse, idsLancamentos };
}

describe('admin.repasses.resolverManualPago (aperture-477nz)', () => {
  let rig: TestRig;
  beforeEach(async () => {
    rig = await buildRig();
  });

  it('books identically to auto-pago: status pago, records admin codigo, stamps transferidoEm, clears flag', async () => {
    const { idRepasse, idsLancamentos } = await seedVerificandoFlagged(rig);

    const result = await rig.caller.admin.repasses.resolverManualPago({
      motivo: 'Conferido no extrato sintético',
      idRepasse,
      codigoSolicitacao: CANDIDATO_CODIGO,
    });

    expect(result.status).toBe('pago');
    expect(result.needsManualResolution).toBe(false);

    const repasse = await rig.livroFinanceiroRepository.findRepasseById(idRepasse as never);
    expect(repasse?.status).toBe('pago');
    expect(repasse?.interCodigoSolicitacao).toBe(CANDIDATO_CODIGO);
    expect(repasse?.needsManualResolution).toBe(false);
    // §10.1 debit point — the linked lançamentos stamp transferidoEm, exactly
    // like the auto-pago path.
    for (const l of await rig.livroFinanceiroRepository.findLancamentosByIds(
      idsLancamentos as never,
    )) {
      expect(l.transferidoEm).toEqual(T1);
    }
    // An audit row carrying the acting admin was appended.
    const attempts = await rig.livroFinanceiroRepository.findTransferAttemptsByRepasseId(
      idRepasse as never,
    );
    expect(attempts.at(-1)?.outcome).toBe('pago');
    expect(attempts.at(-1)?.codigoSolicitacao).toBe(CANDIDATO_CODIGO);
    expect(attempts.at(-1)?.requestSummary).toContain('resolucao_manual_pago_por:');
  });

  it('aperture-puali: "Confirmei que saiu" works with only idRepasse (no motivo, no codigo)', async () => {
    const { idRepasse } = await seedVerificandoFlagged(rig);
    const result = await rig.caller.admin.repasses.resolverManualPago({ idRepasse });
    expect(result.status).toBe('pago');
  });

  it('is a no-op on a non-flagged repasse (never entered manual resolution): does not book, does not stamp', async () => {
    // solicitado repasse — never flagged. The idempotent repo guard no-ops.
    const { idRepasse, idsLancamentos } = await seedPendingRepasse(rig);

    const result = await rig.caller.admin.repasses.resolverManualPago({
      motivo: 'Conferido no extrato sintético',
      idRepasse,
      codigoSolicitacao: CANDIDATO_CODIGO,
    });

    // Returns the current (unchanged) state — no illegal booking.
    expect(result.status).toBe('solicitado');
    const repasse = await rig.livroFinanceiroRepository.findRepasseById(idRepasse as never);
    expect(repasse?.status).toBe('solicitado');
    expect(repasse?.interCodigoSolicitacao).toBeNull();
    for (const l of await rig.livroFinanceiroRepository.findLancamentosByIds(
      idsLancamentos as never,
    )) {
      expect(l.transferidoEm).toBeNull();
    }
  });

  it('is idempotent under a double-click: the second call is a no-op, no second debit', async () => {
    const { idRepasse, idsLancamentos } = await seedVerificandoFlagged(rig);

    await rig.caller.admin.repasses.resolverManualPago({
      motivo: 'Conferido no extrato sintético',
      idRepasse,
      codigoSolicitacao: CANDIDATO_CODIGO,
    });
    const second = await rig.caller.admin.repasses.resolverManualPago({
      motivo: 'Conferido no extrato sintético',
      idRepasse,
      codigoSolicitacao: 'a_different_codigo',
    });

    // Already pago — the second call neither re-books nor overwrites the codigo.
    expect(second.status).toBe('pago');
    const repasse = await rig.livroFinanceiroRepository.findRepasseById(idRepasse as never);
    expect(repasse?.interCodigoSolicitacao).toBe(CANDIDATO_CODIGO);
    for (const l of await rig.livroFinanceiroRepository.findLancamentosByIds(
      idsLancamentos as never,
    )) {
      expect(l.transferidoEm).toEqual(T1); // stamped once, not re-stamped
    }
  });

  it('maps a missing repasse to NOT_FOUND', async () => {
    await expect(
      rig.caller.admin.repasses.resolverManualPago({
        motivo: 'Conferido no extrato sintético',
        idRepasse: randomUUID(),
        codigoSolicitacao: CANDIDATO_CODIGO,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('rejects a blank codigoSolicitacao with BAD_REQUEST', async () => {
    const { idRepasse } = await seedVerificandoFlagged(rig);
    await expect(
      rig.caller.admin.repasses.resolverManualPago({
        motivo: 'Conferido no extrato sintético',
        idRepasse,
        codigoSolicitacao: '   ',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

describe('45h33 retired unchecked manual-failure route', () => {
  it('never permits an assertion to bypass fresh Inter evidence', async () => {
    const rig = await buildRig();
    const { idRepasse } = await seedVerificandoFlagged(rig);
    await expect(
      rig.caller.admin.repasses.resolverManualFalhou({ idRepasse }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect((await rig.livroFinanceiroRepository.findRepasseById(idRepasse as never))?.status).toBe(
      'verificando',
    );
  });
});
