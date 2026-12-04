/**
 * Resgates 1.0 — consulta e baixa manual dos saldos do EuNeném 1.0 (aperture-gjx7j).
 *
 * "Registrar transferência realizada" NÃO envia dinheiro: só registra, no
 * Postgres, uma transferência que a operação já fez por fora. Nada aqui chama
 * Inter/Stripe nem escreve no MySQL legado.
 *
 * Dupla baixa é impedida por:
 *   - transação + SELECT … FOR UPDATE na linha estável `legado_saldos`;
 *   - versão esperada (a tela que abriu o saldo precisa estar atual);
 *   - idempotency key UNIQUE (repetir a mesma chave devolve a mesma baixa);
 *   - teto = saldo original do snapshot ativo − Σ baixas, calculado na transação.
 * Correção = lançamento reversor (reverte_id UNIQUE ⇒ só uma vez) + novo
 * lançamento opcional, na mesma transação. As tabelas são append-only.
 * A auditoria nunca guarda CPF/agência/conta.
 */
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Database } from '../../../../src/adapters/database.js';

export const STATUS_RESGATE_LEGADO = [
  'em_revisao',
  'a_pagar',
  'disponivel_nao_solicitado',
  'quitado',
  'sem_saldo',
] as const;
export type StatusResgateLegado = (typeof STATUS_RESGATE_LEGADO)[number];

export class ResgateLegadoInvalidoError extends Error {
  override name = 'ResgateLegadoInvalidoError';
}
export class ResgateLegadoConflitoError extends Error {
  override name = 'ResgateLegadoConflitoError';
}
export class ResgateLegadoNaoEncontradoError extends Error {
  override name = 'ResgateLegadoNaoEncontradoError';
}

export interface SnapshotAtivo {
  readonly id: string;
  readonly origem: string;
  readonly snapshotTomadoEm: Date;
  readonly importadoEm: Date;
}

export async function snapshotAtivo(db: Database): Promise<SnapshotAtivo | null> {
  const row = await db
    .selectFrom('legado_snapshots')
    .select(['id', 'origem', 'snapshot_tomado_em', 'importado_em'])
    .orderBy('importado_em', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  if (!row) return null;
  return {
    id: row.id,
    origem: row.origem,
    snapshotTomadoEm: new Date(row.snapshot_tomado_em),
    importadoEm: new Date(row.importado_em),
  };
}

interface LinhaSaldo {
  legacy_profile_id: number;
  nome: string | null;
  nome_responsavel: string | null;
  tem_conta_bancaria: boolean;
  bruto_cents: string;
  liquido_solicitado_cents: string;
  liquido_disponivel_cents: string;
  taxa_resgate_cents: string;
  saldo_original_cents: string;
  transferido_legado_cents: string;
  aguardando_liberacao_cents: string;
  aguardando_liberacao_antigo_cents: string;
  registrado_cents: string;
  saldo_cents: string;
  status: StatusResgateLegado;
  motivos: string[];
  versao: number;
}

/** Narrows `saldosCte` before any per-row work: the result is the same rows `WHERE`-filtered afterwards. */
interface EscopoSaldos {
  /** Only saldo > 0. Baixas never sum below zero, so saldo > 0 ⇒ present with saldo_original_cents > 0. */
  readonly comSaldo?: boolean;
  readonly legacyProfileId?: number;
  /** Only the active snapshot's rows whose bank-account document is this CPF (11 digits). */
  readonly cpf?: string;
  /** Only the active snapshot's rows whose login e-mail is this one (already lower-cased). */
  readonly email?: string;
}

/**
 * `documento` is the raw legacy `bank_accounts.document_number` (free text,
 * masked or not): compare digits only. Written verbatim so the planner matches
 * `legado_beneficiarios_cpf_idx` (aperture-i8x75) — keep both in sync.
 */
const documentoDigitos = (alias: string) => sql.raw(`regexp_replace(${alias}.documento, '[^0-9]', '', 'g')`);

/**
 * A search that is a CPF — 11 digits, optionally masked as 000.000.000-00 —
 * normalized to its digits; anything else is a name / profile-id search.
 * Profile ids have at most 9 digits, so the two never overlap.
 */
export function cpfDaBusca(busca: string): string | null {
  const b = busca.trim();
  return /^\d{3}\.?\d{3}\.?\d{3}-?\d{2}$/.test(b) ? b.replace(/\D/g, '') : null;
}

/**
 * A search containing "@" is an e-mail: exact, case-insensitive match on the
 * legacy login e-mail (aperture-2ttnw), through `legado_beneficiarios_email_idx`.
 */
export function emailDaBusca(busca: string): string | null {
  const b = busca.trim().toLowerCase();
  return b.includes('@') ? b : null;
}

/**
 * Every profile in the active snapshot plus every profile holding baixas that
 * vanished from it (zero + review), with live baixas.
 *
 * Shaped for the read model's indexes (aperture-vi6zx): active rows come from
 * `legado_beneficiarios` by (snapshot_id, …) — the partial `com_saldo` index
 * when `comSaldo` — and the name fallback from older snapshots only runs for
 * rows without a name (One-Time Filter), by `legado_beneficiarios_profile_idx`.
 * It used to run for all ~20k profiles on every request, each probe scanning
 * the whole primary key.
 */
function saldosCte(snapshotId: string, escopo: EscopoSaldos = {}) {
  const id = escopo.legacyProfileId;
  const doPerfil = (col: string) => (id === undefined ? sql`true` : sql`${sql.ref(col)} = ${id}`);
  return sql`
    WITH reg AS (
      SELECT legacy_profile_id, sum(valor_cents) AS registrado FROM legado_baixas
      WHERE ${doPerfil('legacy_profile_id')} GROUP BY legacy_profile_id
    ), desatualizadas AS (
      -- Live (never reversed) transfers booked on a snapshot whose money picture for
      -- this profile differs from the active one: needs explicit reconciliation.
      SELECT DISTINCT t.legacy_profile_id
      FROM legado_baixas t
      LEFT JOIN legado_beneficiarios antes ON antes.snapshot_id = t.snapshot_id AND antes.legacy_profile_id = t.legacy_profile_id
      LEFT JOIN legado_beneficiarios agora ON agora.snapshot_id = ${snapshotId} AND agora.legacy_profile_id = t.legacy_profile_id
      WHERE t.tipo = 'transferencia' AND ${doPerfil('t.legacy_profile_id')}
        AND NOT EXISTS (SELECT 1 FROM legado_baixas r WHERE r.reverte_id = t.id)
        AND antes.fingerprint_financeiro IS DISTINCT FROM agora.fingerprint_financeiro
    ), linhas AS (
      SELECT b.legacy_profile_id, true AS presente, b.nome, b.nome_responsavel, b.tem_conta_bancaria,
        b.bruto_cents, b.liquido_solicitado_cents, b.liquido_disponivel_cents, b.taxa_resgate_cents,
        b.saldo_original_cents, b.transferido_legado_cents, b.aguardando_liberacao_cents,
        b.aguardando_liberacao_antigo_cents, b.em_revisao, b.motivos
      FROM legado_beneficiarios b
      WHERE b.snapshot_id = ${snapshotId} AND ${doPerfil('b.legacy_profile_id')}
        AND ${escopo.comSaldo ? sql`b.saldo_original_cents > 0` : sql`true`}
        AND ${escopo.cpf === undefined ? sql`true` : sql`${documentoDigitos('b')} = ${escopo.cpf}`}
        AND ${escopo.email === undefined ? sql`true` : sql`lower(b.email) = ${escopo.email}`}
      UNION ALL
      SELECT reg.legacy_profile_id, false, NULL, NULL, false, 0, 0, 0, 0, 0, 0, 0, 0, true, '{}'
      FROM reg
      -- Absent from the active snapshot ⇒ no bank account / e-mail there to match.
      WHERE ${escopo.comSaldo || escopo.cpf !== undefined || escopo.email !== undefined ? sql`false` : sql`true`}
        AND NOT EXISTS (
          SELECT 1 FROM legado_beneficiarios b WHERE b.snapshot_id = ${snapshotId} AND b.legacy_profile_id = reg.legacy_profile_id
        )
    ), base AS (
      SELECT l.legacy_profile_id, s.versao, l.presente,
        coalesce(l.nome, ultimo.nome) AS nome, coalesce(l.nome_responsavel, ultimo.nome_responsavel) AS nome_responsavel,
        l.tem_conta_bancaria, l.bruto_cents, l.liquido_solicitado_cents, l.liquido_disponivel_cents, l.taxa_resgate_cents,
        l.saldo_original_cents, l.transferido_legado_cents, l.aguardando_liberacao_cents,
        l.aguardando_liberacao_antigo_cents, l.em_revisao, l.motivos,
        coalesce(reg.registrado, 0) AS registrado,
        des.legacy_profile_id IS NOT NULL AS desatualizado
      FROM linhas l
      JOIN legado_saldos s ON s.legacy_profile_id = l.legacy_profile_id
      LEFT JOIN desatualizadas des ON des.legacy_profile_id = l.legacy_profile_id
      LEFT JOIN reg ON reg.legacy_profile_id = l.legacy_profile_id
      LEFT JOIN LATERAL (
        -- The active snapshot is the latest import, so a named active row is its own
        -- "latest name": the fallback only matters when the active row has none.
        SELECT x.nome, x.nome_responsavel FROM legado_beneficiarios x JOIN legado_snapshots sn ON sn.id = x.snapshot_id
        WHERE l.nome IS NULL AND x.legacy_profile_id = l.legacy_profile_id AND x.nome IS NOT NULL
        ORDER BY sn.importado_em DESC LIMIT 1
      ) ultimo ON true
    ), saldos AS (
      SELECT base.*, saldo_original_cents - registrado AS saldo_cents,
        motivos
          || CASE WHEN NOT presente THEN ARRAY['ausente_no_snapshot_ativo'] ELSE '{}'::text[] END
          || CASE WHEN registrado > saldo_original_cents THEN ARRAY['registrado_excede_saldo'] ELSE '{}'::text[] END
          || CASE WHEN desatualizado THEN ARRAY['snapshot_mudou_apos_registro'] ELSE '{}'::text[] END
          AS motivos_efetivos,
        CASE
          WHEN em_revisao OR NOT presente OR registrado > saldo_original_cents OR desatualizado THEN 'em_revisao'
          WHEN saldo_original_cents - registrado > 0 AND liquido_solicitado_cents > 0 THEN 'a_pagar'
          WHEN saldo_original_cents - registrado > 0 THEN 'disponivel_nao_solicitado'
          WHEN registrado > 0 OR transferido_legado_cents > 0 THEN 'quitado'
          ELSE 'sem_saldo'
        END AS status
      FROM base
    )
  `;
}

const SELECT_SALDO = sql`
  legacy_profile_id, nome, nome_responsavel, tem_conta_bancaria, bruto_cents::text, liquido_solicitado_cents::text,
  liquido_disponivel_cents::text, taxa_resgate_cents::text, saldo_original_cents::text, transferido_legado_cents::text,
  aguardando_liberacao_cents::text, aguardando_liberacao_antigo_cents::text, registrado::text AS registrado_cents, saldo_cents::text, status, motivos_efetivos AS motivos, versao
`;

export interface ItemListaResgate {
  readonly legacyProfileId: number;
  readonly nome: string | null;
  readonly nomeResponsavel: string | null;
  readonly temContaBancaria: boolean;
  readonly saldoOriginalCents: number;
  readonly registradoCents: number;
  readonly saldoCents: number;
  readonly status: StatusResgateLegado;
}

export interface PaginaResgates {
  readonly snapshot: SnapshotAtivo | null;
  readonly items: ItemListaResgate[];
  readonly totalCount: number;
  readonly counts: Record<StatusResgateLegado, number>;
  /** Profiles with saldo > 0 (the default view), regardless of the other filters. */
  readonly comSaldoCount: number;
  readonly totais: { saldoOriginalCents: number; registradoCents: number; saldoCents: number };
}

const zeroCounts = (): Record<StatusResgateLegado, number> => ({
  em_revisao: 0,
  a_pagar: 0,
  disponivel_nao_solicitado: 0,
  quitado: 0,
  sem_saldo: 0,
});

export async function listarResgates(
  db: Database,
  input: { busca?: string; status?: StatusResgateLegado; comSaldo?: boolean; page: number; pageSize: number },
): Promise<PaginaResgates> {
  const snapshot = await snapshotAtivo(db);
  if (!snapshot) {
    return {
      snapshot,
      items: [],
      totalCount: 0,
      counts: zeroCounts(),
      comSaldoCount: 0,
      totais: { saldoOriginalCents: 0, registradoCents: 0, saldoCents: 0 },
    };
  }
  const busca = input.busca?.trim() ?? '';
  // Never log or trace `cpf` / `email`: they only go to Postgres as bound parameters.
  const cpf = cpfDaBusca(busca);
  const email = cpf === null ? emailDaBusca(busca) : null;
  const id = /^\d{1,9}$/.test(busca) ? Number(busca) : null;
  const like = `%${busca.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const filtroBusca =
    busca === ''
      ? sql`true`
      : cpf !== null
        ? sql`legacy_profile_id IN (
            SELECT b.legacy_profile_id FROM legado_beneficiarios b
            WHERE b.snapshot_id = ${snapshot.id} AND ${documentoDigitos('b')} = ${cpf}
          )`
        : email !== null
          ? sql`legacy_profile_id IN (
              SELECT b.legacy_profile_id FROM legado_beneficiarios b
              WHERE b.snapshot_id = ${snapshot.id} AND lower(b.email) = ${email}
            )`
          : sql`(legacy_profile_id = ${id} OR nome ILIKE ${like} OR nome_responsavel ILIKE ${like})`;
  const filtroStatus = input.status ? sql`status = ${input.status}` : sql`true`;
  const filtroSaldo = input.comSaldo ? sql`saldo_cents > 0` : sql`true`;

  const pagina = await sql<LinhaSaldo>`
    ${saldosCte(snapshot.id, {
      comSaldo: input.comSaldo,
      ...(cpf === null ? {} : { cpf }),
      ...(email === null ? {} : { email }),
    })}
    SELECT ${SELECT_SALDO} FROM saldos WHERE ${filtroBusca} AND ${filtroStatus} AND ${filtroSaldo}
    ORDER BY legacy_profile_id LIMIT ${input.pageSize} OFFSET ${(input.page - 1) * input.pageSize}
  `.execute(db);
  const agregados = await sql<{
    status: StatusResgateLegado;
    n: number;
    original: string;
    registrado: string;
    saldo: string;
    filtrado: number;
    com_saldo: number;
  }>`
    ${saldosCte(snapshot.id)}
    SELECT status, count(*)::int AS n, sum(saldo_original_cents)::text AS original, sum(registrado)::text AS registrado,
      sum(saldo_cents)::text AS saldo,
      count(*) FILTER (WHERE ${filtroBusca} AND ${filtroStatus} AND ${filtroSaldo})::int AS filtrado,
      count(*) FILTER (WHERE saldo_cents > 0)::int AS com_saldo
    FROM saldos GROUP BY status
  `.execute(db);

  const counts = zeroCounts();
  const totais = { saldoOriginalCents: 0, registradoCents: 0, saldoCents: 0 };
  let totalCount = 0;
  let comSaldoCount = 0;
  for (const a of agregados.rows) {
    counts[a.status] = a.n;
    comSaldoCount += a.com_saldo;
    totais.saldoOriginalCents += Number(a.original);
    totais.registradoCents += Number(a.registrado);
    totais.saldoCents += Number(a.saldo);
    totalCount += a.filtrado;
  }
  return {
    snapshot,
    items: pagina.rows.map((r) => ({
      legacyProfileId: r.legacy_profile_id,
      nome: r.nome,
      nomeResponsavel: r.nome_responsavel,
      temContaBancaria: r.tem_conta_bancaria,
      saldoOriginalCents: Number(r.saldo_original_cents),
      registradoCents: Number(r.registrado_cents),
      saldoCents: Number(r.saldo_cents),
      status: r.status,
    })),
    totalCount,
    counts,
    comSaldoCount,
    totais,
  };
}

async function carregarSaldo(db: Database, snapshotId: string, legacyProfileId: number): Promise<LinhaSaldo | null> {
  const r = await sql<LinhaSaldo>`
    ${saldosCte(snapshotId, { legacyProfileId })} SELECT ${SELECT_SALDO} FROM saldos WHERE legacy_profile_id = ${legacyProfileId}
  `.execute(db);
  return r.rows[0] ?? null;
}

export interface DetalheResgate {
  readonly legacyProfileId: number;
  readonly nome: string | null;
  readonly nomeResponsavel: string | null;
  /** Legacy login e-mail (PII: admin detail only). */
  readonly email: string | null;
  readonly status: StatusResgateLegado;
  readonly motivos: string[];
  readonly podeRegistrar: boolean;
  readonly versao: number;
  readonly brutoCents: number;
  readonly taxasCents: number;
  readonly liquidoSolicitadoCents: number;
  readonly liquidoDisponivelCents: number;
  readonly taxaResgateCents: number;
  readonly saldoOriginalCents: number;
  readonly transferidoLegadoCents: number;
  /** Awaiting release counted into `saldoOriginalCents` (REGRA_AGUARDANDO_LIBERACAO at import). */
  readonly aguardandoLiberacaoCents: number;
  /** Awaiting release shown but NOT counted ("antigo"). */
  readonly aguardandoLiberacaoAntigoCents: number;
  readonly registradoCents: number;
  readonly saldoCents: number;
  readonly snapshot: SnapshotAtivo;
  readonly contaBancaria: {
    banco: number | null;
    agencia: string | null;
    agenciaDv: string | null;
    conta: string | null;
    contaDv: string | null;
    tipo: string | null;
    titular: string | null;
    documento: string | null;
  } | null;
  readonly pagamentos: {
    origem: 'antiga' | 'nova';
    legacyId: number;
    paymentStatus: number | null;
    paymentType: string;
    criadoEm: string | null;
    brutoCents: number;
    liquidoCents: number;
    classe: string;
    motivos: string[];
    pedidoIds: number[];
    /** Gift item(s) and giver's name from the legacy payment (PII: admin detail only). */
    presente: string | null;
    presenteador: string | null;
    aguardandoContado: boolean;
  }[];
  readonly pedidos: {
    origem: 'antiga' | 'nova';
    legacyId: number;
    status: string;
    platform: string;
    criadoEm: string;
    amountCents: number;
    feeCents: number;
    liquidoCents: number;
    classe: string;
    motivos: string[];
  }[];
  readonly historico: {
    id: string;
    tipo: 'transferencia' | 'reversao';
    valorCents: number;
    dataEfetiva: string;
    referenciaBancaria: string;
    motivo: string;
    ator: string;
    criadoEm: Date;
    reverteId: string | null;
    revertida: boolean;
  }[];
}

export async function detalharResgate(db: Database, legacyProfileId: number): Promise<DetalheResgate | null> {
  const snapshot = await snapshotAtivo(db);
  if (!snapshot) return null;
  const s = await carregarSaldo(db, snapshot.id, legacyProfileId);
  if (!s) return null;

  const [beneficiario, pagamentos, pedidos, historico] = await Promise.all([
    db
      .selectFrom('legado_beneficiarios')
      .select([
        'tem_conta_bancaria',
        'banco_codigo',
        'agencia',
        'agencia_dv',
        'conta',
        'conta_dv',
        'tipo_conta',
        'titular',
        'documento',
        'email',
      ])
      .where('snapshot_id', '=', snapshot.id)
      .where('legacy_profile_id', '=', legacyProfileId)
      .executeTakeFirst(),
    sql<{
      familia: 'antiga' | 'nova';
      legacy_id: number;
      payment_status: number | null;
      payment_type: string;
      criado_em: string | null;
      bruto_cents: string;
      liquido_cents: string;
      classe: string;
      motivos: string[];
      pedido_ids: number[];
      presente: string | null;
      presenteador: string | null;
      aguardando_contado: boolean;
    }>`
      SELECT p.familia, p.legacy_id, p.payment_status, p.payment_type, to_char(p.criado_em, 'YYYY-MM-DD HH24:MI:SS') AS criado_em,
        p.bruto_cents::text, p.liquido_cents::text, p.classe, p.motivos, p.presente, p.presenteador, p.aguardando_contado,
        coalesce(array_agg(DISTINCT i.pedido_legacy_id) FILTER (WHERE i.pedido_legacy_id IS NOT NULL), '{}') AS pedido_ids
      FROM legado_pagamentos p
      LEFT JOIN legado_pedido_itens i ON i.snapshot_id = p.snapshot_id AND i.familia = p.familia AND i.pagamento_legacy_id = p.legacy_id
      WHERE p.snapshot_id = ${snapshot.id} AND p.legacy_profile_id = ${legacyProfileId}
      GROUP BY p.familia, p.legacy_id, p.payment_status, p.payment_type, p.criado_em, p.bruto_cents, p.liquido_cents, p.classe, p.motivos,
        p.presente, p.presenteador, p.aguardando_contado
      ORDER BY p.criado_em NULLS LAST, p.familia, p.legacy_id
    `.execute(db),
    sql<{
      familia: 'antiga' | 'nova';
      legacy_id: number;
      status: string;
      platform: string;
      criado_em: string;
      amount: number;
      fee: number;
      liquido_cents: string;
      classe: string;
      motivos: string[];
    }>`
      SELECT familia, legacy_id, status, platform, to_char(criado_em, 'YYYY-MM-DD HH24:MI:SS') AS criado_em, amount, fee,
        liquido_cents::text, classe, motivos
      FROM legado_pedidos WHERE snapshot_id = ${snapshot.id} AND legacy_profile_id = ${legacyProfileId}
      ORDER BY criado_em, familia, legacy_id
    `.execute(db),
    sql<{
      id: string;
      tipo: 'transferencia' | 'reversao';
      valor_cents: string;
      data_efetiva: string;
      referencia_bancaria: string;
      motivo: string;
      ator: string;
      criado_em: Date;
      reverte_id: string | null;
      revertida: boolean;
    }>`
      SELECT b.id, b.tipo, b.valor_cents::text, to_char(b.data_efetiva, 'YYYY-MM-DD') AS data_efetiva, b.referencia_bancaria,
        b.motivo, b.ator, b.criado_em, b.reverte_id,
        EXISTS (SELECT 1 FROM legado_baixas r WHERE r.reverte_id = b.id) AS revertida
      FROM legado_baixas b WHERE b.legacy_profile_id = ${legacyProfileId}
      ORDER BY b.criado_em DESC, b.id
    `.execute(db),
  ]);

  const bruto = Number(s.bruto_cents);
  const original = Number(s.saldo_original_cents);
  const conta = beneficiario?.tem_conta_bancaria ? beneficiario : null;
  return {
    legacyProfileId,
    nome: s.nome,
    nomeResponsavel: s.nome_responsavel,
    email: beneficiario?.email ?? null,
    status: s.status,
    motivos: s.motivos,
    podeRegistrar: s.status !== 'em_revisao' && Number(s.saldo_cents) > 0,
    versao: s.versao,
    brutoCents: bruto,
    taxasCents: bruto - original,
    liquidoSolicitadoCents: Number(s.liquido_solicitado_cents),
    liquidoDisponivelCents: Number(s.liquido_disponivel_cents),
    taxaResgateCents: Number(s.taxa_resgate_cents),
    saldoOriginalCents: original,
    transferidoLegadoCents: Number(s.transferido_legado_cents),
    aguardandoLiberacaoCents: Number(s.aguardando_liberacao_cents),
    aguardandoLiberacaoAntigoCents: Number(s.aguardando_liberacao_antigo_cents),
    registradoCents: Number(s.registrado_cents),
    saldoCents: Number(s.saldo_cents),
    snapshot,
    contaBancaria: conta
      ? {
          banco: conta.banco_codigo,
          agencia: conta.agencia,
          agenciaDv: conta.agencia_dv,
          conta: conta.conta,
          contaDv: conta.conta_dv,
          tipo: conta.tipo_conta,
          titular: conta.titular,
          documento: conta.documento,
        }
      : null,
    pagamentos: pagamentos.rows.map((p) => ({
      origem: p.familia,
      legacyId: p.legacy_id,
      paymentStatus: p.payment_status,
      paymentType: p.payment_type,
      criadoEm: p.criado_em,
      brutoCents: Number(p.bruto_cents),
      liquidoCents: Number(p.liquido_cents),
      classe: p.classe,
      motivos: p.motivos,
      pedidoIds: p.pedido_ids,
      presente: p.presente,
      presenteador: p.presenteador,
      aguardandoContado: p.aguardando_contado,
    })),
    pedidos: pedidos.rows.map((p) => ({
      origem: p.familia,
      legacyId: p.legacy_id,
      status: p.status,
      platform: p.platform,
      criadoEm: p.criado_em,
      amountCents: p.amount,
      feeCents: p.fee,
      liquidoCents: Number(p.liquido_cents),
      classe: p.classe,
      motivos: p.motivos,
    })),
    historico: historico.rows.map((h) => ({
      id: h.id,
      tipo: h.tipo,
      valorCents: Number(h.valor_cents),
      dataEfetiva: h.data_efetiva,
      referenciaBancaria: h.referencia_bancaria,
      motivo: h.motivo,
      ator: h.ator,
      criadoEm: h.criado_em,
      reverteId: h.reverte_id,
      revertida: h.revertida,
    })),
  };
}

// ── Escrita ────────────────────────────────────────────────────────────────

export interface DadosTransferencia {
  readonly valorCents: number;
  readonly dataEfetiva: string;
  readonly referenciaBancaria: string;
}

function hojeSaoPaulo(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(now);
}

function validarTransferencia(d: DadosTransferencia, now: Date): DadosTransferencia {
  if (!Number.isSafeInteger(d.valorCents) || d.valorCents <= 0) {
    throw new ResgateLegadoInvalidoError('Valor deve ser um número inteiro positivo de centavos.');
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d.dataEfetiva);
  const valida =
    m !== null &&
    new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).toISOString().slice(0, 10) === d.dataEfetiva;
  if (!valida) throw new ResgateLegadoInvalidoError('Data efetiva inválida.');
  if (d.dataEfetiva > hojeSaoPaulo(now)) throw new ResgateLegadoInvalidoError('Data efetiva não pode ser futura.');
  if (d.dataEfetiva < '2015-01-01') throw new ResgateLegadoInvalidoError('Data efetiva anterior ao EuNeném 1.0.');
  const referenciaBancaria = d.referenciaBancaria.trim();
  if (referenciaBancaria === '' || referenciaBancaria.length > 200) {
    throw new ResgateLegadoInvalidoError('Referência bancária é obrigatória (até 200 caracteres).');
  }
  return { ...d, referenciaBancaria };
}

function validarMotivo(motivo: string): string {
  const m = motivo.trim();
  if (m === '' || m.length > 1000) throw new ResgateLegadoInvalidoError('Motivo é obrigatório (até 1000 caracteres).');
  return m;
}

/** Canonical hash of a write command: a replayed key must carry the very same command. */
function hashComando(comando: Record<string, unknown>): string {
  const canonico = JSON.stringify(Object.keys(comando).sort().map((k) => [k, comando[k] ?? null]));
  return createHash('sha256').update(canonico).digest('hex');
}

function validarChave(key: string): void {
  if (!/^[A-Za-z0-9:_-]{8,100}$/.test(key)) throw new ResgateLegadoInvalidoError('Chave de idempotência inválida.');
}

type Tx = Parameters<Parameters<ReturnType<Database['transaction']>['execute']>[0]>[0];

async function travarSaldo(tx: Tx, legacyProfileId: number): Promise<number> {
  const row = await tx
    .selectFrom('legado_saldos')
    .select('versao')
    .where('legacy_profile_id', '=', legacyProfileId)
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw new ResgateLegadoNaoEncontradoError('Beneficiária do 1.0 não encontrada.');
  return row.versao;
}

async function inserirTransferencia(
  tx: Tx,
  ator: string,
  snapshotId: string,
  legacyProfileId: number,
  d: DadosTransferencia,
  motivo: string,
  idempotencyKey: string,
  comandoSha256: string,
): Promise<string> {
  const s = await carregarSaldo(tx, snapshotId, legacyProfileId);
  if (!s) throw new ResgateLegadoNaoEncontradoError('Beneficiária do 1.0 não encontrada.');
  if (s.status === 'em_revisao') {
    throw new ResgateLegadoInvalidoError(`Saldo em revisão; baixa bloqueada (${s.motivos.join(', ')}).`);
  }
  if (d.valorCents > Number(s.saldo_cents)) {
    throw new ResgateLegadoInvalidoError(`Valor excede o saldo disponível (${s.saldo_cents} centavos).`);
  }
  const id = randomUUID();
  await tx
    .insertInto('legado_baixas')
    .values({
      id,
      legacy_profile_id: legacyProfileId,
      tipo: 'transferencia',
      valor_cents: d.valorCents,
      data_efetiva: d.dataEfetiva,
      referencia_bancaria: d.referenciaBancaria,
      motivo,
      ator,
      idempotency_key: idempotencyKey,
      comando_sha256: comandoSha256,
      snapshot_id: snapshotId,
    })
    .execute();
  return id;
}

async function auditar(tx: Tx, ator: string, acao: string, legacyProfileId: number, snapshotId: string, detalhes: object) {
  await tx
    .insertInto('legado_auditoria')
    .values({ ator, acao, legacy_profile_id: legacyProfileId, snapshot_id: snapshotId, detalhes: JSON.stringify(detalhes) })
    .execute();
}

export async function registrarTransferencia(
  db: Database,
  ator: string,
  input: DadosTransferencia & {
    legacyProfileId: number;
    motivo: string;
    idempotencyKey: string;
    versaoEsperada: number;
  },
  now: Date,
): Promise<{ id: string; replay: boolean; versao: number }> {
  const dados = validarTransferencia(input, now);
  const motivo = validarMotivo(input.motivo);
  validarChave(input.idempotencyKey);
  const comando = hashComando({
    op: 'registrar',
    ator,
    legacyProfileId: input.legacyProfileId,
    valorCents: dados.valorCents,
    dataEfetiva: dados.dataEfetiva,
    referenciaBancaria: dados.referenciaBancaria,
    motivo,
  });
  return db.transaction().execute(async (tx) => {
    const versao = await travarSaldo(tx, input.legacyProfileId);
    const anterior = await tx
      .selectFrom('legado_baixas')
      .select(['id', 'comando_sha256'])
      .where('idempotency_key', '=', input.idempotencyKey)
      .executeTakeFirst();
    if (anterior) {
      if (anterior.comando_sha256 !== comando) {
        throw new ResgateLegadoConflitoError('Chave de idempotência já usada para outro registro.');
      }
      return { id: anterior.id, replay: true, versao };
    }
    if (versao !== input.versaoEsperada) {
      throw new ResgateLegadoConflitoError('O saldo mudou desde que a tela foi aberta. Recarregue antes de registrar.');
    }
    const snapshot = await snapshotAtivo(tx);
    if (!snapshot) throw new ResgateLegadoNaoEncontradoError('Nenhum snapshot do 1.0 importado.');
    const id = await inserirTransferencia(
      tx,
      ator,
      snapshot.id,
      input.legacyProfileId,
      dados,
      motivo,
      input.idempotencyKey,
      comando,
    );
    await tx
      .updateTable('legado_saldos')
      .set({ versao: versao + 1 })
      .where('legacy_profile_id', '=', input.legacyProfileId)
      .execute();
    await auditar(tx, ator, 'registrar_transferencia', input.legacyProfileId, snapshot.id, {
      baixaId: id,
      valorCents: dados.valorCents,
      dataEfetiva: dados.dataEfetiva,
      referenciaBancaria: dados.referenciaBancaria,
      motivo,
      versao: versao + 1,
    });
    return { id, replay: false, versao: versao + 1 };
  });
}

export async function corrigirRegistro(
  db: Database,
  ator: string,
  input: {
    baixaId: string;
    motivo: string;
    idempotencyKey: string;
    versaoEsperada: number;
    novo?: DadosTransferencia;
  },
  now: Date,
): Promise<{ reversaoId: string; novoId: string | null; replay: boolean; versao: number }> {
  const motivo = validarMotivo(input.motivo);
  const novo = input.novo ? validarTransferencia(input.novo, now) : null;
  validarChave(input.idempotencyKey);
  const comando = hashComando({ op: 'corrigir', ator, baixaId: input.baixaId, motivo, novo });
  return db.transaction().execute(async (tx) => {
    const original = await tx
      .selectFrom('legado_baixas')
      .select(['id', 'legacy_profile_id', 'tipo', 'valor_cents', 'data_efetiva', 'referencia_bancaria'])
      .where('id', '=', input.baixaId)
      .executeTakeFirst();
    if (!original || original.tipo !== 'transferencia') {
      throw new ResgateLegadoNaoEncontradoError('Registro de transferência não encontrado.');
    }
    const profileId = original.legacy_profile_id;
    const versao = await travarSaldo(tx, profileId);
    const anterior = await tx
      .selectFrom('legado_baixas')
      .select(['id', 'reverte_id', 'comando_sha256'])
      .where('idempotency_key', '=', input.idempotencyKey)
      .executeTakeFirst();
    if (anterior) {
      if (anterior.reverte_id !== original.id || anterior.comando_sha256 !== comando) {
        throw new ResgateLegadoConflitoError('Chave de idempotência já usada para outro registro.');
      }
      const novoAnterior = await tx
        .selectFrom('legado_baixas')
        .select('id')
        .where('idempotency_key', '=', `${input.idempotencyKey}:novo`)
        .executeTakeFirst();
      return { reversaoId: anterior.id, novoId: novoAnterior?.id ?? null, replay: true, versao };
    }
    if (versao !== input.versaoEsperada) {
      throw new ResgateLegadoConflitoError('O saldo mudou desde que a tela foi aberta. Recarregue antes de corrigir.');
    }
    const jaRevertida = await tx
      .selectFrom('legado_baixas')
      .select('id')
      .where('reverte_id', '=', original.id)
      .executeTakeFirst();
    if (jaRevertida) throw new ResgateLegadoInvalidoError('Este registro já foi corrigido.');
    const snapshot = await snapshotAtivo(tx);
    if (!snapshot) throw new ResgateLegadoNaoEncontradoError('Nenhum snapshot do 1.0 importado.');

    const reversaoId = randomUUID();
    await tx
      .insertInto('legado_baixas')
      .values({
        id: reversaoId,
        legacy_profile_id: profileId,
        tipo: 'reversao',
        valor_cents: -Number(original.valor_cents),
        reverte_id: original.id,
        data_efetiva: original.data_efetiva,
        referencia_bancaria: original.referencia_bancaria,
        motivo,
        ator,
        idempotency_key: input.idempotencyKey,
        comando_sha256: comando,
        snapshot_id: snapshot.id,
      })
      .execute();
    const novoId = novo
      ? await inserirTransferencia(
          tx,
          ator,
          snapshot.id,
          profileId,
          novo,
          motivo,
          `${input.idempotencyKey}:novo`,
          comando,
        )
      : null;
    await tx
      .updateTable('legado_saldos')
      .set({ versao: versao + 1 })
      .where('legacy_profile_id', '=', profileId)
      .execute();
    await auditar(tx, ator, 'corrigir_registro', profileId, snapshot.id, {
      baixaOriginalId: original.id,
      reversaoId,
      valorRevertidoCents: Number(original.valor_cents),
      novoId,
      novo,
      motivo,
      versao: versao + 1,
    });
    return { reversaoId, novoId, replay: false, versao: versao + 1 };
  });
}
