import { type Kysely, sql } from 'kysely';

/**
 * aperture-s7njl — auditoria das aprovações PIX provadas pelo extrato Inter.
 *
 * Incidente 07/12: uma cob PAGA (crédito com o nosso txid no extrato) seguia
 * ATIVA no GET /cob e o reconciliador a rejeitou. Agora o reconciliador
 * consulta o extrato antes de rejeitar, e o admin pode "Conciliar com
 * extrato" um pagamento rejeitado como ATIVA_EXPIRADA.
 *
 * Uma linha por pagamento (PK), gravada na MESMA transação do CAS de
 * aprovação vencedor: existe sse a aprovação por extrato aconteceu. Guarda a
 * evidência (txid, E2E, valor, horário do crédito) e, quando `origem='admin'`,
 * quem clicou.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`CREATE TABLE pix_extrato_conciliacoes (
    id_pagamento uuid PRIMARY KEY REFERENCES pagamentos(id),
    txid text NOT NULL,
    e2e_id text NOT NULL CHECK (e2e_id ~ '^[A-Za-z0-9]{32}$'),
    valor_cents bigint NOT NULL CHECK (valor_cents > 0),
    creditado_em timestamptz NOT NULL,
    origem text NOT NULL CHECK (origem IN ('reconciliador', 'admin')),
    status_anterior text NOT NULL CHECK (status_anterior IN ('pendente', 'processing', 'rejeitado')),
    ator_id_usuario text,
    ator_email text,
    conciliado_em timestamptz NOT NULL,
    CHECK (
      (origem = 'admin' AND ator_id_usuario IS NOT NULL AND ator_email IS NOT NULL
        AND status_anterior = 'rejeitado')
      OR (origem = 'reconciliador' AND ator_id_usuario IS NULL AND ator_email IS NULL
        AND status_anterior IN ('pendente', 'processing'))
    )
  )`.execute(db);
  await sql`CREATE UNIQUE INDEX pix_extrato_conciliacoes_e2e_uniq ON pix_extrato_conciliacoes (e2e_id)`.execute(
    db,
  );
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE pix_extrato_conciliacoes`.execute(db);
}
