/**
 * aperture-vigbl — novo resgate com outro ainda `solicitado`.
 *
 * Contra Postgres real: o que impede pagar duas vezes é o carimbo
 * `id_repasse` de cada presente, não mais um índice por lista. Todo teste
 * termina em `expectLivroIntegro`, que confere a invariante no banco.
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LivroFinanceiroRepositoryPostgres } from '../../src/adapters/pagamentos/financeiro/livro-repository.postgres.js';
import type { LancamentoFinanceiro } from '../../src/domain/pagamentos/financeiro/entities/lancamento-financeiro.js';
import { FinanceiroSaldoDisponivelInsuficienteError } from '../../src/errors/pagamentos/financeiro/saldo-disponivel-insuficiente.error.js';
import { NoopLogger } from '../../src/observability/noop-logger.js';
import { noopTracer } from '../../src/observability/tracer.js';
import { solicitarRepasseRecebedor } from '../../src/use-cases/pagamentos/financeiro/solicitar-repasse-recebedor.js';
import { seedLancamentoParents } from '../helpers/seed-lancamento-parents.js';
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.js';

const PAST = new Date('2026-12-01T12:00:00Z');
const T1 = new Date('2026-12-20T12:00:00Z');
const T2 = new Date('2026-12-20T13:00:00Z');
const T3 = new Date('2026-12-20T14:00:00Z');

let testDb: TestDatabase;
let repo: LivroFinanceiroRepositoryPostgres;

beforeAll(async () => {
  testDb = await createTestDatabase();
}, 60_000);

async function limpar() {
  await sql`DELETE FROM repasse_transfer_attempts`.execute(testDb.db);
  await sql`DELETE FROM lancamentos_financeiros`.execute(testDb.db);
  await sql`DELETE FROM repasses_recebedor`.execute(testDb.db);
}

beforeEach(async () => {
  await limpar();
  repo = new LivroFinanceiroRepositoryPostgres(testDb.db);
});

afterAll(async () => {
  await limpar();
  await testDb.teardown();
});

/** Cria pagamento aprovado e liberado, sem o lançamento (o presente "a caminho"). */
async function prepararPresente(idCampanha: string, amountCents: number) {
  const lancamento = {
    id: randomUUID(),
    idPagamento: randomUUID(),
    idItemPagamento: randomUUID(),
    idContribuicao: randomUUID(),
    idCampanha,
    tipo: 'credito_saldo_recebedor',
    amountCents,
    criadoEm: PAST,
    transferidoEm: null,
    canceladoEm: null,
    idRepasse: null,
  } as unknown as LancamentoFinanceiro;
  await seedLancamentoParents(testDb.db, [lancamento]);
  await sql`UPDATE pagamentos SET intencao_balance_transaction_available_on = ${PAST}
    WHERE id = ${lancamento.idPagamento}`.execute(testDb.db);
  return lancamento;
}

async function presente(idCampanha: string, amountCents: number) {
  const lancamento = await prepararPresente(idCampanha, amountCents);
  await repo.saveLancamentos([lancamento]);
  return lancamento;
}

function solicitar(idCampanha: string, em = T1, idRepasse: string = randomUUID()) {
  return repo.solicitarRepasseTransaction({
    idCampanha: idCampanha as never,
    idRepasse: idRepasse as never,
    solicitadoEm: em,
    now: em,
  });
}

function solicitarPeloCasoDeUso(idCampanha: string) {
  return solicitarRepasseRecebedor(
    {
      livroFinanceiroRepository: repo,
      clock: () => T1,
      observability: { logger: new NoopLogger(), tracer: noopTracer() },
    },
    { idRepasse: randomUUID() as never, idCampanha: idCampanha as never },
  );
}

async function idsDoRepasse(idRepasse: string) {
  const linked = await repo.findLancamentosByIdRepasse(idRepasse as never);
  return linked.map((l) => l.id as string).sort();
}

/** Nenhum repasse zerado; cada repasse vivo vale exatamente a soma dos seus presentes. */
async function expectLivroIntegro(idCampanha: string) {
  const { rows } = await sql<{ id: string; status: string; valor: number; soma: number }>`
    SELECT r.id, r.status, r.amount_cents AS valor,
           coalesce(sum(l.amount_cents), 0)::int AS soma
      FROM repasses_recebedor r
      LEFT JOIN lancamentos_financeiros l ON l.id_repasse = r.id
      WHERE r.id_campanha = ${idCampanha}
      GROUP BY r.id
  `.execute(testDb.db);
  for (const row of rows) {
    expect(row.valor).toBeGreaterThan(0);
    if (row.status !== 'cancelado') expect(row.soma).toBe(row.valor);
  }
  return rows;
}

function separar<T>(resultados: PromiseSettledResult<T>[]) {
  const ok = resultados.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
  const erros = resultados.flatMap((r) => (r.status === 'rejected' ? [r.reason as unknown] : []));
  return { ok, erros };
}

describe('aperture-vigbl — novo resgate com outro ainda solicitado (Postgres)', () => {
  it('pedido A, presente novo, pedido B: presentes separados e valores certos', async () => {
    const idCampanha = randomUUID();
    const a1 = await presente(idCampanha, 1000);
    const a2 = await presente(idCampanha, 2500);
    const a = await solicitar(idCampanha, T1);

    const b1 = await presente(idCampanha, 700);
    const b = await solicitar(idCampanha, T2);

    expect(a.repasse.amountCents).toBe(3500);
    expect(b.repasse.amountCents).toBe(700);
    expect(await idsDoRepasse(a.repasse.id)).toEqual([a1.id, a2.id].sort());
    expect(await idsDoRepasse(b.repasse.id)).toEqual([b1.id]);
    expect(await expectLivroIntegro(idCampanha)).toHaveLength(2);

    // Extrato da lista e fila do admin leem os dois, separados.
    const daLista = await repo.findRepassesByIdCampanha(idCampanha as never);
    expect(daLista.map((r) => r.id).sort()).toEqual([a.repasse.id, b.repasse.id].sort());
    const fila = await repo.findRepassesPaginated({
      statusFilter: 'solicitado',
      cursor: null,
      limit: 20,
    });
    expect(fila.repasses.map((r) => [r.id, r.amountCents])).toEqual([
      [b.repasse.id, 700],
      [a.repasse.id, 3500],
    ]);
  });

  it('sem presente novo, o segundo pedido dá saldo insuficiente e não grava nada', async () => {
    const idCampanha = randomUUID();
    await presente(idCampanha, 1000);
    await solicitar(idCampanha);

    await expect(solicitar(idCampanha, T2)).rejects.toBeInstanceOf(
      FinanceiroSaldoDisponivelInsuficienteError,
    );
    expect(await expectLivroIntegro(idCampanha)).toHaveLength(1);
  });

  it.each([
    ['repositório', 60, (id: string) => solicitar(id).then((r) => r.repasse)],
    ['caso de uso', 30, solicitarPeloCasoDeUso],
  ] as const)(
    'dois pedidos simultâneos (%s, %i vezes): um ganha, outro sem saldo',
    async (_nome, vezes, pedir) => {
      for (let i = 0; i < vezes; i++) {
        const idCampanha = randomUUID();
        // Metade das rodadas já tem um pedido pendente, que não pode mudar.
        const anterior = i % 2 === 0 ? await presente(idCampanha, 1500) : null;
        const pendente = anterior ? await solicitar(idCampanha) : null;
        const novos = [await presente(idCampanha, 1000), await presente(idCampanha, 500)];

        const { ok, erros } = separar(
          await Promise.allSettled([pedir(idCampanha), pedir(idCampanha)]),
        );

        expect(ok).toHaveLength(1);
        expect(erros).toHaveLength(1);
        expect(erros[0]).toBeInstanceOf(FinanceiroSaldoDisponivelInsuficienteError);
        expect(ok[0]?.amountCents).toBe(1500);
        expect(await idsDoRepasse(ok[0]?.id as string)).toEqual(novos.map((l) => l.id).sort());
        if (pendente && anterior) {
          expect(await idsDoRepasse(pendente.repasse.id)).toEqual([anterior.id]);
        }
        expect(await expectLivroIntegro(idCampanha)).toHaveLength(pendente ? 2 : 1);
      }
    },
    120_000,
  );

  it('presente que chega durante pedidos simultâneos entra em exatamente um repasse', async () => {
    for (let i = 0; i < 40; i++) {
      const idCampanha = randomUUID();
      const inicial = await presente(idCampanha, 1000);
      const chegando = await prepararPresente(idCampanha, 300);

      const [, ...pedidos] = await Promise.allSettled([
        repo.saveLancamentos([chegando]),
        solicitar(idCampanha),
        solicitar(idCampanha),
      ]);
      const { ok, erros } = separar(pedidos as PromiseSettledResult<unknown>[]);
      expect(ok.length).toBeGreaterThanOrEqual(1);
      for (const erro of erros) {
        expect(erro).toBeInstanceOf(FinanceiroSaldoDisponivelInsuficienteError);
      }

      // O que sobrou (se sobrou) sai num pedido seguinte.
      const sobra = await repo.findLancamentosDisponiveisByIdCampanha(idCampanha as never, T2);
      if (sobra.length > 0) await solicitar(idCampanha, T2);

      const repasses = await expectLivroIntegro(idCampanha);
      expect(repasses.reduce((soma, r) => soma + r.valor, 0)).toBe(1300);
      const ids = (await Promise.all(repasses.map((r) => idsDoRepasse(r.id)))).flat();
      expect(ids.sort()).toEqual([inicial.id, chegando.id].sort());
    }
  }, 120_000);

  it.each([
    'manual',
    'pix',
  ] as const)('aprovar A (%s) enquanto B é pedido não mistura os presentes', async (via) => {
    for (let i = 0; i < 25; i++) {
      const idCampanha = randomUUID();
      const a1 = await presente(idCampanha, 1000);
      const { repasse: a } = await solicitar(idCampanha);
      const b1 = await presente(idCampanha, 400);

      const aprovarA = () =>
        via === 'manual'
          ? repo.aprovarRepasseTransaction({
              idRepasse: a.id,
              aprovadoEm: T2,
              bankTransferRef: 'TED-1',
            })
          : repo.aprovarRepassePixTransaction(
              { idRepasse: a.id, aprovadoEm: T2, transferReferencia: `ref-${a.id}` },
              async () => {},
            );
      const [aprovado, { repasse: b }] = await Promise.all([aprovarA(), solicitar(idCampanha, T2)]);

      expect(aprovado.repasse).toMatchObject({ status: 'aprovado', amountCents: 1000 });
      expect(await repo.findRepasseById(b.id)).toMatchObject({
        status: 'solicitado',
        amountCents: 400,
      });
      const [doA] = await repo.findLancamentosByIdRepasse(a.id);
      const [doB] = await repo.findLancamentosByIdRepasse(b.id);
      expect(doA).toMatchObject({ id: a1.id, transferidoEm: via === 'manual' ? T2 : null });
      expect(doB).toMatchObject({ id: b1.id, transferidoEm: null });
      await expectLivroIntegro(idCampanha);
    }
  }, 120_000);

  it('cancelar A que falhou devolve só os presentes de A; B fica intacto', async () => {
    const idCampanha = randomUUID();
    const a1 = await presente(idCampanha, 1000);
    const { repasse: a } = await solicitar(idCampanha, T1);
    const b1 = await presente(idCampanha, 400);
    const { repasse: b } = await solicitar(idCampanha, T2);
    await sql`UPDATE repasses_recebedor SET status = 'falhou', aprovado_em = ${T2},
      transfer_referencia = 'ref-a' WHERE id = ${a.id}`.execute(testDb.db);

    const cancelado = await repo.cancelarRepasseTransaction({
      idRepasse: a.id,
      canceladoPor: 'admin-test',
      agora: T3,
    });

    expect(cancelado.lancamentosLiberados).toBe(1);
    expect(await repo.findRepasseById(b.id)).toEqual(b);
    expect(await idsDoRepasse(b.id)).toEqual([b1.id]);
    const livres = await repo.findLancamentosDisponiveisByIdCampanha(idCampanha as never, T3);
    expect(livres.map((l) => l.id)).toEqual([a1.id]);

    const { repasse: c, idsLancamentosClaimados } = await solicitar(idCampanha, T3);
    expect(c.amountCents).toBe(1000);
    expect(idsLancamentosClaimados).toEqual([a1.id]);
    await expectLivroIntegro(idCampanha);
  });

  it('se nem todo presente selecionado for carimbado, o pedido inteiro é desfeito', async () => {
    const idCampanha = randomUUID();
    const l1 = await presente(idCampanha, 1000);
    await presente(idCampanha, 500);
    // Trigger que faz o UPDATE pular uma linha: simula perda do carimbo.
    await sql`CREATE FUNCTION vigbl_pula_carimbo() RETURNS trigger LANGUAGE plpgsql AS
      $fn$ BEGIN IF OLD.amount_cents = 500 THEN RETURN NULL; END IF; RETURN NEW; END $fn$`.execute(
      testDb.db,
    );
    await sql`CREATE TRIGGER vigbl_pula_carimbo BEFORE UPDATE ON lancamentos_financeiros
      FOR EACH ROW EXECUTE FUNCTION vigbl_pula_carimbo()`.execute(testDb.db);
    try {
      await expect(solicitar(idCampanha)).rejects.toThrow(/1 de 2/);
    } finally {
      await sql`DROP TRIGGER vigbl_pula_carimbo ON lancamentos_financeiros`.execute(testDb.db);
      await sql`DROP FUNCTION vigbl_pula_carimbo()`.execute(testDb.db);
    }

    expect(await expectLivroIntegro(idCampanha)).toHaveLength(0);
    expect((await repo.findLancamentosByIds([l1.id]))[0]?.idRepasse).toBeNull();
  });
});
