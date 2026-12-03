import { type Kysely, sql } from 'kysely';

/**
 * aperture-vi6zx — índices de leitura da tela Resgates 1.0.
 *
 *   - `legado_beneficiarios_profile_idx`: o nome de snapshots anteriores é
 *     buscado por legacy_profile_id, que era só a 2ª coluna da PK (cada busca
 *     varria a PK inteira, uma vez por beneficiária).
 *   - `legado_beneficiarios_com_saldo_idx`: a visão padrão ("com saldo") são
 *     ~126 de ~20k beneficiárias por snapshot.
 *   - `legado_pedido_itens_pagamento_idx`: o detalhe junta itens por pagamento;
 *     o único índice era por pedido.
 *
 * Só acrescenta índices; nenhuma tabela ou dado muda.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`CREATE INDEX legado_beneficiarios_profile_idx ON legado_beneficiarios (legacy_profile_id)`.execute(
    db,
  );
  await sql`CREATE INDEX legado_beneficiarios_com_saldo_idx ON legado_beneficiarios (snapshot_id, legacy_profile_id)
    WHERE saldo_original_cents > 0`.execute(db);
  await sql`CREATE INDEX legado_pedido_itens_pagamento_idx
    ON legado_pedido_itens (snapshot_id, familia, pagamento_legacy_id)`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX legado_pedido_itens_pagamento_idx`.execute(db);
  await sql`DROP INDEX legado_beneficiarios_com_saldo_idx`.execute(db);
  await sql`DROP INDEX legado_beneficiarios_profile_idx`.execute(db);
}
