import { type Kysely, sql } from 'kysely';

/**
 * aperture-gjx7j — Resgates 1.0: read model dos saldos do EuNeném 1.0.
 *
 *   - `legado_snapshots`: um import de um snapshot do MySQL legado. O hash do
 *     manifesto é a idempotência: reimportar o mesmo snapshot não faz nada.
 *     O manifesto guarda só agregados (contagens/somas), nunca PII.
 *   - `legado_pagamentos` / `legado_pedidos` / `legado_pedido_itens`: cópia
 *     por snapshot das duas famílias (`antiga` = wishlist_payments +
 *     withdraw_requests + withdraw_request_items; `nova` =
 *     new_wishlist_payments + new_withdraw_requests via withdraw_id), com os
 *     valores originais verbatim e a classificação calculada no import.
 *   - `legado_beneficiarios`: um resumo por (snapshot, profile) com o saldo
 *     original e os dados bancários históricos (só para o detalhe admin).
 *   - `legado_saldos`: uma linha estável por profile legado, independente do
 *     snapshot. É a linha travada (FOR UPDATE) e versionada ao registrar
 *     transferências; todo import incrementa todas as versões (tela velha ⇒ CONFLICT).
 *   - `legado_pagamento_donos`: primeiro dono de cada pagamento/ID de provedor;
 *     mudança de dono entre snapshots vira revisão (nunca nova oferta).
 *   - `legado_baixas` / `legado_auditoria`: append-only (trigger). Correção é
 *     um lançamento reversor; nada é apagado nem editado.
 *
 * Só acrescenta tabelas; nada existente muda. Nenhuma marcação volta ao MySQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE legado_snapshots (
      id uuid PRIMARY KEY,
      manifest_sha256 text NOT NULL UNIQUE CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
      manifest jsonb NOT NULL,
      origem text NOT NULL,
      snapshot_tomado_em timestamptz NOT NULL,
      importado_em timestamptz NOT NULL DEFAULT now(),
      importado_por text NOT NULL
    )
  `.execute(db);

  await sql`
    CREATE TABLE legado_pagamentos (
      snapshot_id uuid NOT NULL REFERENCES legado_snapshots(id),
      familia text NOT NULL CHECK (familia IN ('antiga', 'nova')),
      legacy_id integer NOT NULL,
      legacy_profile_id integer,
      payment_status integer,
      payment_type text NOT NULL,
      price double precision,
      eunenem_fee double precision NOT NULL,
      credit_card_fixed_fee double precision,
      credit_card_variable_fee double precision,
      expected_liquid_payment double precision NOT NULL,
      amount_paid integer NOT NULL,
      gateway_fixed_fee integer NOT NULL,
      gateway_variable_fee integer NOT NULL,
      stripe_order_id text,
      criado_em timestamp,
      bruto_cents bigint NOT NULL,
      liquido_cents bigint NOT NULL,
      classe text NOT NULL,
      motivos text[] NOT NULL DEFAULT '{}',
      PRIMARY KEY (snapshot_id, familia, legacy_id)
    )
  `.execute(db);
  await sql`CREATE INDEX legado_pagamentos_profile_idx ON legado_pagamentos (snapshot_id, legacy_profile_id)`.execute(
    db,
  );

  await sql`
    CREATE TABLE legado_pedidos (
      snapshot_id uuid NOT NULL REFERENCES legado_snapshots(id),
      familia text NOT NULL CHECK (familia IN ('antiga', 'nova')),
      legacy_id integer NOT NULL,
      legacy_profile_id integer NOT NULL,
      amount integer NOT NULL,
      fee integer NOT NULL,
      status text NOT NULL,
      platform text NOT NULL,
      criado_em timestamp NOT NULL,
      modificado_em timestamp NOT NULL,
      liquido_cents bigint NOT NULL,
      classe text NOT NULL,
      motivos text[] NOT NULL DEFAULT '{}',
      PRIMARY KEY (snapshot_id, familia, legacy_id)
    )
  `.execute(db);
  await sql`CREATE INDEX legado_pedidos_profile_idx ON legado_pedidos (snapshot_id, legacy_profile_id)`.execute(
    db,
  );

  await sql`
    CREATE TABLE legado_pedido_itens (
      snapshot_id uuid NOT NULL REFERENCES legado_snapshots(id),
      familia text NOT NULL CHECK (familia IN ('antiga', 'nova')),
      pedido_legacy_id integer NOT NULL,
      pagamento_legacy_id integer NOT NULL
    )
  `.execute(db);
  await sql`CREATE INDEX legado_pedido_itens_pedido_idx ON legado_pedido_itens (snapshot_id, familia, pedido_legacy_id)`.execute(
    db,
  );

  await sql`
    CREATE TABLE legado_beneficiarios (
      snapshot_id uuid NOT NULL REFERENCES legado_snapshots(id),
      legacy_profile_id integer NOT NULL,
      nome text,
      nome_responsavel text,
      tem_conta_bancaria boolean NOT NULL,
      banco_codigo integer,
      agencia text,
      agencia_dv text,
      conta text,
      conta_dv text,
      tipo_conta text,
      titular text,
      documento text,
      bruto_cents bigint NOT NULL,
      liquido_solicitado_cents bigint NOT NULL,
      liquido_disponivel_cents bigint NOT NULL,
      taxa_resgate_cents bigint NOT NULL,
      saldo_original_cents bigint NOT NULL CHECK (saldo_original_cents >= 0),
      transferido_legado_cents bigint NOT NULL,
      em_revisao boolean NOT NULL,
      motivos text[] NOT NULL DEFAULT '{}',
      fingerprint_financeiro text NOT NULL CHECK (fingerprint_financeiro ~ '^[0-9a-f]{64}$'),
      PRIMARY KEY (snapshot_id, legacy_profile_id)
    )
  `.execute(db);

  // First profile that owned each payment identity (`familia:id`, `provedor:<id>`).
  // A later snapshot that moves it to another profile sends both to review.
  await sql`
    CREATE TABLE legado_pagamento_donos (
      chave text PRIMARY KEY,
      legacy_profile_id integer NOT NULL,
      snapshot_id uuid NOT NULL REFERENCES legado_snapshots(id)
    )
  `.execute(db);

  await sql`
    CREATE TABLE legado_saldos (
      legacy_profile_id integer PRIMARY KEY,
      versao integer NOT NULL DEFAULT 0 CHECK (versao >= 0),
      criado_em timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db);

  await sql`
    CREATE TABLE legado_baixas (
      id uuid PRIMARY KEY,
      legacy_profile_id integer NOT NULL REFERENCES legado_saldos(legacy_profile_id),
      tipo text NOT NULL CHECK (tipo IN ('transferencia', 'reversao')),
      valor_cents bigint NOT NULL,
      reverte_id uuid UNIQUE REFERENCES legado_baixas(id),
      data_efetiva date NOT NULL,
      referencia_bancaria text NOT NULL CHECK (btrim(referencia_bancaria) <> ''),
      motivo text NOT NULL CHECK (btrim(motivo) <> ''),
      ator text NOT NULL,
      idempotency_key text NOT NULL UNIQUE,
      comando_sha256 text NOT NULL CHECK (comando_sha256 ~ '^[0-9a-f]{64}$'),
      snapshot_id uuid NOT NULL REFERENCES legado_snapshots(id),
      criado_em timestamptz NOT NULL DEFAULT now(),
      CHECK ((tipo = 'transferencia' AND valor_cents > 0 AND reverte_id IS NULL)
          OR (tipo = 'reversao' AND valor_cents < 0 AND reverte_id IS NOT NULL))
    )
  `.execute(db);
  await sql`CREATE INDEX legado_baixas_profile_idx ON legado_baixas (legacy_profile_id, criado_em)`.execute(
    db,
  );

  await sql`
    CREATE TABLE legado_auditoria (
      id bigserial PRIMARY KEY,
      ocorrido_em timestamptz NOT NULL DEFAULT now(),
      ator text NOT NULL,
      acao text NOT NULL,
      legacy_profile_id integer,
      snapshot_id uuid REFERENCES legado_snapshots(id),
      detalhes jsonb NOT NULL DEFAULT '{}'
    )
  `.execute(db);

  await sql`
    CREATE FUNCTION legado_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION '% é append-only', TG_TABLE_NAME;
    END
    $$
  `.execute(db);
  await sql`CREATE TRIGGER legado_baixas_append_only BEFORE UPDATE OR DELETE ON legado_baixas
    FOR EACH ROW EXECUTE FUNCTION legado_append_only()`.execute(db);
  await sql`CREATE TRIGGER legado_auditoria_append_only BEFORE UPDATE OR DELETE ON legado_auditoria
    FOR EACH ROW EXECUTE FUNCTION legado_append_only()`.execute(db);
  // Row triggers do not fire on TRUNCATE; block it explicitly.
  await sql`CREATE TRIGGER legado_baixas_no_truncate BEFORE TRUNCATE ON legado_baixas
    FOR EACH STATEMENT EXECUTE FUNCTION legado_append_only()`.execute(db);
  await sql`CREATE TRIGGER legado_auditoria_no_truncate BEFORE TRUNCATE ON legado_auditoria
    FOR EACH STATEMENT EXECUTE FUNCTION legado_append_only()`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM legado_baixas) THEN
      RAISE EXCEPTION 'Cannot drop legacy payout evidence: legado_baixas is not empty';
    END IF;
  END $$`.execute(db);
  await sql`DROP TABLE legado_auditoria`.execute(db);
  await sql`DROP TABLE legado_baixas`.execute(db);
  await sql`DROP FUNCTION legado_append_only()`.execute(db);
  await sql`DROP TABLE legado_saldos`.execute(db);
  await sql`DROP TABLE legado_pagamento_donos`.execute(db);
  await sql`DROP TABLE legado_beneficiarios`.execute(db);
  await sql`DROP TABLE legado_pedido_itens`.execute(db);
  await sql`DROP TABLE legado_pedidos`.execute(db);
  await sql`DROP TABLE legado_pagamentos`.execute(db);
  await sql`DROP TABLE legado_snapshots`.execute(db);
}
