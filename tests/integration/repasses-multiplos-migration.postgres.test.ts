import { randomUUID } from 'node:crypto';
import { type Kysely, sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { down, up } from '../../migrations/20261222_089_repasses_multiplos_solicitados.js';
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.js';

/** aperture-vigbl — migration 089, em container próprio (ela muda o schema). */
describe('089 repasses múltiplos solicitados', () => {
  let testDb: TestDatabase;
  let db: Kysely<unknown>;

  beforeAll(async () => {
    testDb = await createTestDatabase({ isolated: true });
    db = testDb.db as unknown as Kysely<unknown>;
  }, 120_000);
  afterAll(async () => {
    await testDb?.teardown();
  });

  // Como o migrator de produção: cada passo dentro de uma transação.
  const subir = () => db.transaction().execute((tx) => up(tx));
  const descer = () => db.transaction().execute((tx) => down(tx));
  const inserir = (idCampanha: string, amountCents: number) =>
    sql`INSERT INTO repasses_recebedor (id, id_campanha, amount_cents, status, solicitado_em)
      VALUES (${randomUUID()}, ${idCampanha}, ${amountCents}, 'solicitado', now())`.execute(db);

  async function schema() {
    const { rows } = await sql<{ indice: boolean; check: boolean; validado: boolean | null }>`
      SELECT to_regclass('repasses_um_solicitado_por_campanha') IS NOT NULL AS indice,
        EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'repasses_recebedor_amount_positivo') AS check,
        (SELECT convalidated FROM pg_constraint
          WHERE conname = 'repasses_recebedor_amount_positivo') AS validado
    `.execute(db);
    return rows[0];
  }

  beforeEach(async () => {
    await sql`DELETE FROM repasses_recebedor`.execute(db);
  });

  it('aplicada: vários solicitados por lista passam, valor zero ou negativo não', async () => {
    expect(await schema()).toEqual({ indice: false, check: true, validado: false });
    const idCampanha = randomUUID();
    await inserir(idCampanha, 1000);
    await inserir(idCampanha, 1000);
    // É o que a versão anterior gravaria ao perder a corrida: agora é recusado.
    for (const valor of [0, -1]) {
      await expect(inserir(idCampanha, valor)).rejects.toMatchObject({
        code: '23514',
        constraint: 'repasses_recebedor_amount_positivo',
      });
    }
  });

  it('volta e sobe de novo; uma linha zerada antiga não impede a subida', async () => {
    await descer();
    expect(await schema()).toEqual({ indice: true, check: false, validado: null });
    const idCampanha = randomUUID();
    await inserir(idCampanha, 0);
    await expect(inserir(idCampanha, 1000)).rejects.toMatchObject({ code: '23505' });

    await subir();
    expect(await schema()).toEqual({ indice: false, check: true, validado: false });
    await inserir(idCampanha, 1000);
  });

  it('com vários pedidos pendentes na mesma lista, a volta falha e não muda nada', async () => {
    const idCampanha = randomUUID();
    await inserir(idCampanha, 1000);
    await inserir(idCampanha, 2000);
    await expect(descer()).rejects.toMatchObject({ code: '23505' });
    expect(await schema()).toEqual({ indice: false, check: true, validado: false });
  });

  it('não espera indefinidamente por lock e devolve o lock_timeout da sessão', async () => {
    await descer();
    await db.transaction().execute(async (tx) => {
      await sql`SET LOCAL lock_timeout = '1234ms'`.execute(tx);
      await up(tx);
      const { rows } = await sql<{
        t: string;
      }>`SELECT current_setting('lock_timeout') AS t`.execute(tx);
      expect(rows[0]?.t).toBe('1234ms');
    });

    await descer();
    // Uma transação longa segurando a tabela: a migration desiste em vez de enfileirar o app.
    await db.transaction().execute(async (bloqueio) => {
      await sql`LOCK TABLE repasses_recebedor IN ACCESS SHARE MODE`.execute(bloqueio);
      await expect(subir()).rejects.toMatchObject({ code: '55P03' });
    });
    expect(await schema()).toEqual({ indice: true, check: false, validado: null });
    await subir();
  }, 30_000);
});
