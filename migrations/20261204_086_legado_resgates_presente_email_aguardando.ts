import { type Kysely, sql } from 'kysely';

/**
 * aperture-2ttnw — Resgates 1.0: busca por e-mail, presente no detalhe e
 * saldo "aguardando liberação".
 *
 *   - `legado_beneficiarios.email`: e-mail de login do 1.0 (`users.username`
 *     via profiles → persons → users). Busca exata sem caixa, pelo índice
 *     `(snapshot_id, lower(email))`.
 *   - `legado_pagamentos.presente` / `.presenteador`: item(ns) do presente e o
 *     nome de quem deu (`name` do pagamento). PII: só no detalhe admin.
 *   - `legado_pagamentos.aguardando_contado` e
 *     `legado_beneficiarios.aguardando_liberacao[_antigo]_cents`: pagamentos
 *     status 2 que entram (ou não) no saldo pela regra do import.
 *
 * Só acrescenta colunas (nulas ou com default 0/false) e um índice: o snapshot
 * já importado mantém exatamente os mesmos saldos até o próximo reimport.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE legado_pagamentos
    ADD COLUMN presente text,
    ADD COLUMN presenteador text,
    ADD COLUMN aguardando_contado boolean NOT NULL DEFAULT false`.execute(db);
  await sql`ALTER TABLE legado_beneficiarios
    ADD COLUMN email text,
    ADD COLUMN aguardando_liberacao_cents bigint NOT NULL DEFAULT 0,
    ADD COLUMN aguardando_liberacao_antigo_cents bigint NOT NULL DEFAULT 0`.execute(db);
  await sql`CREATE INDEX legado_beneficiarios_email_idx ON legado_beneficiarios (snapshot_id, lower(email))`.execute(
    db,
  );
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX legado_beneficiarios_email_idx`.execute(db);
  await sql`ALTER TABLE legado_beneficiarios
    DROP COLUMN aguardando_liberacao_antigo_cents,
    DROP COLUMN aguardando_liberacao_cents,
    DROP COLUMN email`.execute(db);
  await sql`ALTER TABLE legado_pagamentos
    DROP COLUMN aguardando_contado,
    DROP COLUMN presenteador,
    DROP COLUMN presente`.execute(db);
}
