/**
 * aperture-vi6zx — Resgates 1.0 at production scale (~20.5k beneficiaries,
 * ~369k payments, 126 with saldo > 0) across two snapshots, through the real
 * importer and the real write path.
 *
 *   - Worst case first: no planner statistics (autovacuum off, no ANALYZE) —
 *     the state right after a bulk import, when the old query took 2.5–5 s
 *     per call. Then again with ANALYZE.
 *   - Every query is re-run under EXPLAIN (ANALYZE) from the SQL the code
 *     actually sent (captured by a Kysely log hook): the default list must use
 *     the partial "com saldo" index and never loop once per profile.
 *   - Parity: every row of every page equals the pre-vi6zx query (kept below
 *     verbatim as the oracle), including absent-from-snapshot, corrected and
 *     snapshot-changed profiles.
 */
import { appendFileSync } from 'node:fs';
import { type CompiledQuery, Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  corrigirRegistro,
  detalharResgate,
  listarResgates,
  registrarTransferencia,
  snapshotAtivo,
} from '../../apps/eunenem-server/server/legado-resgates/admin.js';
import { gravarSnapshotLegado } from '../../apps/eunenem-server/server/legado-resgates/importar.js';
import type { DB } from '../../src/adapters/db-types.generated.js';
import { ESCALA_REAL, leituraEscalaReal, PRIMEIRO_PERFIL } from '../helpers/legado-escala-real.js';
import { leituraSintetica } from '../helpers/legado-read-model-seed.js';
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.js';

const LIMITE_MS = 1000;
const ATOR = 'operacao@example.test';
const now = new Date();
const hoje = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(now);

let rig: TestDatabase;
let pool: pg.Pool;
let db: Kysely<DB>;
const enviadas: CompiledQuery[] = [];

/** Pre-vi6zx `saldosCte`, verbatim: the parity oracle (slow on purpose). */
function saldosOraculo(snapshotId: string) {
  return sql`
  WITH reg AS (
    SELECT legacy_profile_id, sum(valor_cents) AS registrado FROM legado_baixas GROUP BY legacy_profile_id
  ), desatualizadas AS (
    -- Live (never reversed) transfers booked on a snapshot whose money picture for
    -- this profile differs from the active one: needs explicit reconciliation.
    SELECT DISTINCT t.legacy_profile_id
    FROM legado_baixas t
    LEFT JOIN legado_beneficiarios antes ON antes.snapshot_id = t.snapshot_id AND antes.legacy_profile_id = t.legacy_profile_id
    LEFT JOIN legado_beneficiarios agora ON agora.snapshot_id = ${snapshotId} AND agora.legacy_profile_id = t.legacy_profile_id
    WHERE t.tipo = 'transferencia'
      AND NOT EXISTS (SELECT 1 FROM legado_baixas r WHERE r.reverte_id = t.id)
      AND antes.fingerprint_financeiro IS DISTINCT FROM agora.fingerprint_financeiro
  ), base AS (
    SELECT s.legacy_profile_id, s.versao, b.snapshot_id IS NOT NULL AS presente,
      coalesce(b.nome, ultimo.nome) AS nome, coalesce(b.nome_responsavel, ultimo.nome_responsavel) AS nome_responsavel,
      coalesce(b.tem_conta_bancaria, false) AS tem_conta_bancaria,
      coalesce(b.bruto_cents, 0) AS bruto_cents, coalesce(b.liquido_solicitado_cents, 0) AS liquido_solicitado_cents,
      coalesce(b.liquido_disponivel_cents, 0) AS liquido_disponivel_cents, coalesce(b.taxa_resgate_cents, 0) AS taxa_resgate_cents,
      coalesce(b.saldo_original_cents, 0) AS saldo_original_cents, coalesce(b.transferido_legado_cents, 0) AS transferido_legado_cents,
      coalesce(b.em_revisao, true) AS em_revisao, coalesce(b.motivos, '{}') AS motivos,
      coalesce(reg.registrado, 0) AS registrado,
      des.legacy_profile_id IS NOT NULL AS desatualizado
    FROM legado_saldos s
    LEFT JOIN desatualizadas des ON des.legacy_profile_id = s.legacy_profile_id
    LEFT JOIN legado_beneficiarios b ON b.snapshot_id = ${snapshotId} AND b.legacy_profile_id = s.legacy_profile_id
    LEFT JOIN reg ON reg.legacy_profile_id = s.legacy_profile_id
    LEFT JOIN LATERAL (
      SELECT x.nome, x.nome_responsavel FROM legado_beneficiarios x JOIN legado_snapshots sn ON sn.id = x.snapshot_id
      WHERE x.legacy_profile_id = s.legacy_profile_id AND x.nome IS NOT NULL ORDER BY sn.importado_em DESC LIMIT 1
    ) ultimo ON true
    WHERE b.snapshot_id IS NOT NULL OR reg.registrado IS NOT NULL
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

interface Plano {
  'Node Type': string;
  'Index Name'?: string;
  'Relation Name'?: string;
  'Actual Loops'?: number;
  Plans?: Plano[];
}
function nos(p: Plano): Plano[] {
  return [p, ...(p.Plans ?? []).flatMap(nos)];
}

/** Runs `fn`, then EXPLAIN ANALYZEs every SQL it sent; returns wall time and the plans. */
async function medir<T>(fn: () => Promise<T>) {
  enviadas.length = 0;
  const t0 = performance.now();
  const resultado = await fn();
  const ms = performance.now() - t0;
  const planos: { sql: string; execMs: number; nos: Plano[] }[] = [];
  for (const q of [...enviadas]) {
    if (!/^\s*(with|select)/i.test(q.sql)) continue;
    const r = await pool.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${q.sql}`, [...q.parameters]);
    const [plano] = r.rows[0]['QUERY PLAN'] as [{ Plan: Plano; 'Execution Time': number }];
    planos.push({ sql: q.sql, execMs: plano['Execution Time'], nos: nos(plano.Plan) });
    if (process.env.VI6ZX_PLANOS) {
      const txt = await pool.query(`EXPLAIN (ANALYZE) ${q.sql}`, [...q.parameters]);
      appendFileSync(
        process.env.VI6ZX_PLANOS,
        `${txt.rows.map((x) => x['QUERY PLAN']).join('\n')}\n\n`,
      );
    }
  }
  return { resultado, ms, planos };
}
const indices = (planos: { nos: Plano[] }[]) =>
  new Set(planos.flatMap((p) => p.nos.map((n) => n['Index Name']).filter(Boolean)));
/**
 * Most executions of any node reading a table/index matching `alvo` (a skipped
 * One-Time Filter reads nothing). The old query probed legado_beneficiarios
 * once per profile, each probe scanning the whole primary key.
 */
const maxLoops = (planos: { nos: Plano[] }[], alvo = /./) =>
  Math.max(
    0,
    ...planos.flatMap((p) =>
      p.nos
        .filter((n) => alvo.test(n['Relation Name'] ?? '') || alvo.test(n['Index Name'] ?? ''))
        .map((n) => n['Actual Loops'] ?? 0),
    ),
  );
const BENEFICIARIOS = /^legado_beneficiarios/;
/** CPF search must hit the CPF index; "com saldo" + CPF may start from the smaller com_saldo one. */
const indicesCpf = (sqlText: string, input: { comSaldo?: boolean }) =>
  /\bLIMIT\b/.test(sqlText) && input.comSaldo
    ? ['legado_beneficiarios_cpf_idx', 'legado_beneficiarios_com_saldo_idx']
    : ['legado_beneficiarios_cpf_idx'];

/** Same for the e-mail index (aperture-2ttnw). */
const indicesEmail = (sqlText: string, input: { comSaldo?: boolean }) =>
  /\bLIMIT\b/.test(sqlText) && input.comSaldo
    ? ['legado_beneficiarios_email_idx', 'legado_beneficiarios_com_saldo_idx']
    : ['legado_beneficiarios_email_idx'];

const P = (i: number) => PRIMEIRO_PERFIL + i;
const ULTIMO_QUITADO = P(ESCALA_REAL.perfis - 1);

beforeAll(async () => {
  rig = await createTestDatabase({ isolated: true });
  pool = new pg.Pool({ connectionString: rig.connectionUri });
  db = new Kysely<DB>({
    dialect: new PostgresDialect({ pool }),
    log: (e) => {
      if (e.level === 'query') enviadas.push(e.query);
    },
  });
  // Worst case: the planner never learns the tables' sizes.
  for (const t of [
    'legado_snapshots',
    'legado_pagamentos',
    'legado_pedidos',
    'legado_pedido_itens',
    'legado_beneficiarios',
    'legado_pagamento_donos',
    'legado_saldos',
    'legado_baixas',
    'legado_auditoria',
  ]) {
    await sql.raw(`ALTER TABLE ${t} SET (autovacuum_enabled = false)`).execute(db);
  }
  const opts = {
    origem: 'escala-sintetica',
    snapshotTomadoEm: new Date('2026-12-01T03:00:00Z'),
    ator: 'test',
  };
  await gravarSnapshotLegado(db, leituraEscalaReal(), opts);

  // Baixas on the first snapshot: partial, full, and corrected (reversal + new).
  const versao = async (id: number) => (await detalharResgate(db, id))?.versao ?? -1;
  const baixa = async (id: number, valorCents: number, chave: string) =>
    registrarTransferencia(
      db,
      ATOR,
      {
        legacyProfileId: id,
        valorCents,
        dataEfetiva: hoje,
        referenciaBancaria: `pix-${chave}`,
        motivo: 'pago por fora',
        idempotencyKey: `vi6zx-${chave}`,
        versaoEsperada: await versao(id),
      },
      now,
    );
  const saldo0 = (await detalharResgate(db, P(0)))?.saldoCents ?? 0;
  await baixa(P(0), 5000, 'parcial');
  await baixa(P(1), (await detalharResgate(db, P(1)))?.saldoCents ?? 0, 'total');
  const errada = await baixa(P(2), 1234, 'errada');
  await corrigirRegistro(
    db,
    ATOR,
    {
      baixaId: errada.id,
      motivo: 'valor digitado errado',
      idempotencyKey: 'vi6zx-correcao',
      versaoEsperada: await versao(P(2)),
      novo: { valorCents: 4321, dataEfetiva: hoje, referenciaBancaria: 'pix-certa' },
    },
    now,
  );
  await baixa(P(3), 1000, 'some');
  await baixa(P(4), 1000, 'muda');
  expect(saldo0).toBeGreaterThan(5000);

  // Second snapshot: P(3) (with a baixa) vanishes, P(4)'s money changes under its
  // baixa, the last quitado profile loses its profile row (name falls back to the
  // first snapshot's), and a brand-new unrequested profile appears.
  const l1 = leituraEscalaReal();
  const pedidosDe3 = new Set(l1.pedidos.filter((p) => p.profileId === P(3)).map((p) => p.id));
  const pagamentos = l1.pagamentos
    .filter((p) => p.profileId !== P(3))
    .map((p, i, todos) =>
      p.profileId === P(4) && todos[i - 1]?.profileId !== P(4)
        ? { ...p, expectedLiquidPayment: 80 }
        : p,
    );
  const base = pagamentos[pagamentos.length - 1] as (typeof pagamentos)[number];
  pagamentos.push({ ...base, id: base.id + 1, profileId: P(ESCALA_REAL.perfis), paymentStatus: 4 });
  const l2 = leituraSintetica({
    pagamentos,
    pedidos: l1.pedidos.filter((p) => p.profileId !== P(3)),
    vinculos: l1.vinculos.filter((v) => !pedidosDe3.has(v.pedidoId)),
    perfis: [
      ...l1.perfis.filter((p) => p.id !== P(3) && p.id !== ULTIMO_QUITADO),
      { id: P(ESCALA_REAL.perfis), name: 'Novo Perfil', parent_name: null, parent_last_name: null },
    ],
    contas: l1.contas,
  });
  await gravarSnapshotLegado(db, l2, {
    ...opts,
    snapshotTomadoEm: new Date('2026-12-02T03:00:00Z'),
  });
  const stats = await sql<{ n: number }>`
    SELECT count(*)::int AS n FROM pg_stat_user_tables WHERE relname LIKE 'legado_%' AND last_analyze IS NULL AND last_autoanalyze IS NULL
  `.execute(db);
  expect(stats.rows[0]?.n).toBeGreaterThanOrEqual(8);
}, 600_000);

afterAll(async () => {
  await db?.destroy();
  await rig?.teardown();
});

async function todasAsPaginas(input: { comSaldo?: boolean }) {
  const itens = [];
  for (let page = 1; ; page++) {
    const r = await listarResgates(db, { ...input, page, pageSize: 100 });
    itens.push(...r.items);
    if (r.items.length < 100) return { itens, ultima: r };
  }
}

function cenarios(rotulo: string) {
  describe(rotulo, () => {
    it(`default list (com saldo) answers in < ${LIMITE_MS} ms through the partial index, never per profile`, async () => {
      const { resultado, ms, planos } = await medir(() =>
        listarResgates(db, { comSaldo: true, page: 1, pageSize: 50 }),
      );
      expect(ms).toBeLessThan(LIMITE_MS);
      for (const p of planos) expect(p.execMs).toBeLessThan(LIMITE_MS);
      const pagina = planos.filter((p) => /saldo_original_cents > 0/.test(p.sql));
      expect(pagina).toHaveLength(1);
      expect(indices(pagina)).toContain('legado_beneficiarios_com_saldo_idx');
      expect(maxLoops(pagina)).toBeLessThan(1000);
      expect(maxLoops(planos, BENEFICIARIOS)).toBeLessThan(10);
      expect(resultado.items.length).toBe(50);
      expect(resultado.items.every((i) => i.saldoCents > 0)).toBe(true);
      expect(resultado.comSaldoCount).toBe(resultado.totalCount);
    });

    it(`"Todos", last page, status and busca filters each answer in < ${LIMITE_MS} ms`, async () => {
      const entradas = [
        { page: 1, pageSize: 50 },
        { page: Math.ceil((ESCALA_REAL.perfis + 1) / 50), pageSize: 50 },
        { status: 'quitado' as const, page: 200, pageSize: 50 },
        { status: 'em_revisao' as const, comSaldo: true, page: 1, pageSize: 50 },
        { busca: 'Sintético', page: 10, pageSize: 50 },
        { busca: String(P(7)), comSaldo: true, page: 1, pageSize: 50 },
      ];
      for (const input of entradas) {
        const { ms, planos } = await medir(() => listarResgates(db, input));
        expect(ms, JSON.stringify(input)).toBeLessThan(LIMITE_MS);
        expect(maxLoops(planos, BENEFICIARIOS), JSON.stringify(input)).toBeLessThan(10);
      }
    });

    it(`e-mail search (any case) answers in < ${LIMITE_MS} ms through the e-mail index (aperture-2ttnw)`, async () => {
      const alvo = P(7);
      for (const input of [
        { busca: `mae.${alvo}@example.test`, page: 1, pageSize: 50 },
        { busca: `MAE.${alvo}@EXAMPLE.TEST`, comSaldo: true, page: 1, pageSize: 50 },
      ]) {
        const { resultado, ms, planos } = await medir(() => listarResgates(db, input));
        expect(ms, JSON.stringify(input)).toBeLessThan(LIMITE_MS);
        for (const p of planos) expect(p.execMs).toBeLessThan(LIMITE_MS);
        const comEmail = planos.filter((p) => /lower\(b\.email\)/.test(p.sql));
        expect(comEmail.length, JSON.stringify(input)).toBe(2);
        const semIndice = comEmail.filter(
          (p) => ![...indices([p])].some((x) => indicesEmail(p.sql, input).includes(x)),
        );
        expect(semIndice.map((p) => p.sql)).toEqual([]);
        expect(maxLoops(planos, BENEFICIARIOS), JSON.stringify(input)).toBeLessThan(10);
        // Exact match: only the target (P(7) may have no saldo, so "com saldo" may be empty).
        expect(resultado.items.every((i) => i.legacyProfileId === alvo)).toBe(true);
      }
      const todos = await listarResgates(db, {
        busca: `Mae.${alvo}@example.TEST`,
        page: 1,
        pageSize: 50,
      });
      expect(todos.items.map((i) => i.legacyProfileId)).toEqual([alvo]);
    });

    it(`detail with gifts answers in < ${LIMITE_MS} ms`, async () => {
      const { resultado, ms } = await medir(() => detalharResgate(db, P(7)));
      expect(ms).toBeLessThan(LIMITE_MS);
      expect(resultado?.email).toBe(`Mae.${P(7)}@Example.test`);
      expect(resultado?.pagamentos.every((p) => p.presente?.startsWith('Presente sintético'))).toBe(
        true,
      );
    });

    it(`CPF search (masked or not) answers in < ${LIMITE_MS} ms through the CPF index (aperture-i8x75)`, async () => {
      // contaSintetica: documento 000000000NN with NN = profileId % 100, every profile with i % 3 !== 0.
      const alvo = P(7);
      const cpf = `000000000${String(alvo % 100).padStart(2, '0')}`;
      const mascarado = `${cpf.slice(0, 3)}.${cpf.slice(3, 6)}.${cpf.slice(6, 9)}-${cpf.slice(9)}`;
      for (const input of [
        { busca: cpf, page: 1, pageSize: 50 },
        { busca: mascarado, page: 1, pageSize: 50 },
        { busca: mascarado, comSaldo: true, page: 1, pageSize: 50 },
      ]) {
        const { resultado, ms, planos } = await medir(() => listarResgates(db, input));
        expect(ms, JSON.stringify(input)).toBeLessThan(LIMITE_MS);
        for (const p of planos) expect(p.execMs).toBeLessThan(LIMITE_MS);
        const comCpf = planos.filter((p) => /regexp_replace/.test(p.sql));
        expect(comCpf.length, JSON.stringify(input)).toBe(2);
        for (const p of comCpf) {
          const usados = [...indices([p])];
          expect(
            usados.some((i) => indicesCpf(p.sql, input).includes(i)),
            `${usados}`,
          ).toBe(true);
        }
        expect(maxLoops(planos, BENEFICIARIOS), JSON.stringify(input)).toBeLessThan(10);
        expect(resultado.items.map((i) => i.legacyProfileId)).toContain(alvo);
        expect(resultado.items.every((i) => i.legacyProfileId % 100 === alvo % 100)).toBe(true);
      }
    });

    it(`detail answers in < ${LIMITE_MS} ms by key (pedido_itens by pagamento index)`, async () => {
      for (const id of [P(0), P(3), ULTIMO_QUITADO]) {
        const { resultado, ms, planos } = await medir(() => detalharResgate(db, id));
        expect(resultado?.legacyProfileId).toBe(id);
        expect(ms).toBeLessThan(LIMITE_MS);
        expect(maxLoops(planos)).toBeLessThan(1000);
        expect(maxLoops(planos, BENEFICIARIOS)).toBeLessThan(10);
        expect(indices(planos)).toContain('legado_pedido_itens_pagamento_idx');
      }
    });
  });
}

cenarios('without planner statistics (right after the bulk import)');

describe('parity with the pre-vi6zx query, row by row', () => {
  it('every profile, every field, both "Todos" and "com saldo", plus counts and totals', async () => {
    const snap = await snapshotAtivo(db);
    if (!snap) throw new Error('sem snapshot');
    const oraculo = await sql<{
      legacy_profile_id: number;
      nome: string | null;
      nome_responsavel: string | null;
      tem_conta_bancaria: boolean;
      saldo_original_cents: string;
      registrado: string;
      saldo_cents: string;
      status: string;
      motivos_efetivos: string[];
      versao: number;
    }>`${saldosOraculo(snap.id)} SELECT * FROM saldos ORDER BY legacy_profile_id`.execute(db);
    const esperado = oraculo.rows.map((r) => ({
      legacyProfileId: r.legacy_profile_id,
      nome: r.nome,
      nomeResponsavel: r.nome_responsavel,
      temContaBancaria: r.tem_conta_bancaria,
      saldoOriginalCents: Number(r.saldo_original_cents),
      registradoCents: Number(r.registrado),
      saldoCents: Number(r.saldo_cents),
      status: r.status,
    }));
    const todos = await todasAsPaginas({});
    expect(todos.itens).toEqual(esperado);
    const comSaldo = await todasAsPaginas({ comSaldo: true });
    expect(comSaldo.itens).toEqual(esperado.filter((e) => e.saldoCents > 0));
    expect(comSaldo.ultima.comSaldoCount).toBe(comSaldo.itens.length);

    const counts: Record<string, number> = {};
    for (const e of esperado) counts[e.status] = (counts[e.status] ?? 0) + 1;
    expect(
      Object.fromEntries(Object.entries(todos.ultima.counts).filter(([, n]) => n > 0)),
    ).toEqual(counts);
    const soma = (f: (e: (typeof esperado)[number]) => number) =>
      esperado.reduce((a, e) => a + f(e), 0);
    expect(todos.ultima.totais).toEqual({
      saldoOriginalCents: soma((e) => e.saldoOriginalCents),
      registradoCents: soma((e) => e.registradoCents),
      saldoCents: soma((e) => e.saldoCents),
    });

    // The fixture really exercises the edge cases.
    const por = new Map(todos.itens.map((i) => [i.legacyProfileId, i]));
    expect(por.get(P(3))?.status).toBe('em_revisao'); // ausente_no_snapshot_ativo
    expect(por.get(P(4))?.status).toBe('em_revisao'); // snapshot_mudou_apos_registro
    expect(por.get(P(1))?.status).toBe('quitado');
    expect(por.get(P(2))?.registradoCents).toBe(4321);
    expect(por.get(ULTIMO_QUITADO)?.nome).toBe(`Bebê ${ULTIMO_QUITADO} Sintético`);
    const motivos = new Map(oraculo.rows.map((r) => [r.legacy_profile_id, r.motivos_efetivos]));
    expect(motivos.get(P(3))).toContain('ausente_no_snapshot_ativo');
    expect(motivos.get(P(4))).toContain('snapshot_mudou_apos_registro');
    for (const id of [P(0), P(2), P(3), P(4), ULTIMO_QUITADO]) {
      const d = await detalharResgate(db, id);
      expect(d?.motivos).toEqual(motivos.get(id));
      expect(d?.versao).toBe(oraculo.rows.find((r) => r.legacy_profile_id === id)?.versao);
    }
    expect(comSaldo.itens.length).toBeGreaterThanOrEqual(
      ESCALA_REAL.aPagar + ESCALA_REAL.emRevisaoComSaldo - 2,
    );
  }, 120_000);
});

describe('with planner statistics', () => {
  beforeAll(async () => {
    await sql`ANALYZE`.execute(db);
  }, 120_000);
  cenarios('after ANALYZE');
});
