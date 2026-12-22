import { type Kysely, sql } from 'kysely';

/**
 * aperture-vigbl — permite um novo resgate com outro ainda `solicitado`.
 *
 *   - Remove `repasses_um_solicitado_por_campanha` (migration 021). Quem impede
 *     pagar duas vezes é o carimbo `lancamentos_financeiros.id_repasse`: cada
 *     presente entra em um único repasse.
 *   - `repasses_recebedor_amount_positivo`: sem o índice, quem perde a corrida
 *     entre dois pedidos simultâneos gravaria um repasse de R$ 0,00, que depois
 *     não pode ser lido. A versão anterior do app, ainda no ar durante o deploy,
 *     recebe um erro nessa corrida em vez de gravar a linha.
 *
 * NOT VALID: não varre a tabela nem falha por linhas antigas; vale para toda
 * escrita nova. Os dois passos só mudam metadados, mas pedem lock exclusivo:
 * o `lock_timeout` faz a migration desistir em vez de enfileirar o app atrás
 * de uma transação longa.
 *
 * Volta: `down` recria o índice e FALHA (sem mudar nada) se alguma lista já
 * tiver mais de um repasse `solicitado`.
 */
const LOCK_TIMEOUT = '5s';

async function comLockTimeout(db: Kysely<unknown>, passos: () => Promise<void>): Promise<void> {
  // O migrator roda todas as migrations numa transação só: devolve o valor da sessão.
  const { rows } = await sql<{ anterior: string }>`
    SELECT current_setting('lock_timeout') AS anterior`.execute(db);
  await sql`SELECT set_config('lock_timeout', ${LOCK_TIMEOUT}, TRUE)`.execute(db);
  await passos();
  await sql`SELECT set_config('lock_timeout', ${rows[0]?.anterior ?? '0'}, TRUE)`.execute(db);
}

export async function up(db: Kysely<unknown>): Promise<void> {
  await comLockTimeout(db, async () => {
    await sql`ALTER TABLE repasses_recebedor
      ADD CONSTRAINT repasses_recebedor_amount_positivo CHECK (amount_cents > 0) NOT VALID`.execute(
      db,
    );
    await sql`DROP INDEX repasses_um_solicitado_por_campanha`.execute(db);
  });
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await comLockTimeout(db, async () => {
    await sql`CREATE UNIQUE INDEX repasses_um_solicitado_por_campanha
      ON repasses_recebedor (id_campanha) WHERE status = 'solicitado'`.execute(db);
    await sql`ALTER TABLE repasses_recebedor
      DROP CONSTRAINT repasses_recebedor_amount_positivo`.execute(db);
  });
}
