import { type Kysely, sql } from 'kysely';

/**
 * aperture-i8x75 — busca por CPF na tela Resgates 1.0.
 *
 * `legado_beneficiarios.documento` vem cru de `bank_accounts.document_number`
 * do 1.0 (texto livre: com ou sem máscara). A busca compara só os dígitos, então
 * o índice é sobre a mesma expressão — `regexp_replace` é IMMUTABLE — e começa
 * pelo snapshot, como toda leitura da tela. Sem ele, cada busca por CPF varreria
 * as ~20k linhas do snapshot ativo.
 *
 * Só acrescenta um índice; nenhuma tabela ou dado muda.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`CREATE INDEX legado_beneficiarios_cpf_idx
    ON legado_beneficiarios (snapshot_id, (regexp_replace(documento, '[^0-9]', '', 'g')))`.execute(
    db,
  );
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX legado_beneficiarios_cpf_idx`.execute(db);
}
