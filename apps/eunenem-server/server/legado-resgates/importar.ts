/**
 * Resgates 1.0 — importador idempotente do snapshot MySQL legado (aperture-gjx7j).
 *
 * Fluxo:
 *   1. MySQL: transação READ ONLY com CONSISTENT SNAPSHOT; lê as duas famílias,
 *      profiles (+ e-mail de login via persons → users) e bank_accounts das
 *      beneficiárias, os nomes dos itens presenteados (products), e os
 *      agregados de origem (COUNT/SUM) na MESMA visão.
 *   2. Confere linhas lidas × COUNT da origem; classifica (classificar.ts).
 *   3. Manifesto = só agregados (sem PII); sha256 das linhas canônicas + das
 *      regras de classificação é a chave de idempotência: mesmo snapshot com
 *      as mesmas regras ⇒ no-op; regra trocada ⇒ reclassifica.
 *   4. Postgres: uma transação, advisory lock, insere tudo, cria as linhas de
 *      trava `legado_saldos` (ON CONFLICT DO NOTHING), audita, e só comita
 *      se a paridade PG × manifesto bater.
 *
 * Nunca escreve no MySQL. Não loga nada (a CLI imprime só o manifesto).
 */
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Connection, RowDataPacket } from 'mysql2/promise';
import type { Database } from '../../../../src/adapters/database.js';
import {
  chavesIdentidade,
  classificarSnapshot,
  DEDUZIR_TAXA_RESGATE_NAO_SOLICITADO,
  type PagamentoLegado,
  type PedidoLegado,
  REGRA_AGUARDANDO_LIBERACAO,
  type RegraAguardandoLiberacao,
  type SnapshotClassificado,
  type VinculoLegado,
} from './classificar.js';

export class ParidadeImportError extends Error {
  constructor(readonly divergencias: string[]) {
    super(`Paridade do import falhou: ${divergencias.join('; ')}`);
    this.name = 'ParidadeImportError';
  }
}

export interface ResultadoImport {
  readonly snapshotId: string;
  readonly jaImportado: boolean;
  readonly manifest: Manifesto;
}

export interface Manifesto {
  readonly versao: 1;
  readonly tabelas: Record<string, number>;
  readonly somasOrigem: Record<string, number>;
  readonly classesPagamento: Record<string, { n: number; bruto: number; liquido: number }>;
  readonly classesPedido: Record<string, { n: number; liquido: number }>;
  readonly beneficiarios: {
    n: number;
    emRevisao: number;
    semContaBancaria: number;
    saldoOriginal: number;
    comEmail: number;
    aguardandoLiberacao: number;
    aguardandoLiberacaoAntigo: number;
  };
  readonly pagamentosSemProfile: number;
  readonly pagamentosAguardandoContados: number;
}

export interface PerfilLegado {
  id: number;
  name: string | null;
  parent_name: string | null;
  parent_last_name: string | null;
  /** Login e-mail (`users.username`). PII: admin search/detail only. */
  email?: string | null;
}
export interface ContaBancariaLegado {
  profile_id: number;
  bank_code: number;
  agencia: string;
  agencia_dv: string | null;
  conta: string;
  conta_dv: string | null;
  tipo: string;
  titular: string;
  documento: string;
}

const DT = (col: string, alias: string) => `DATE_FORMAT(${col}, '%Y-%m-%d %H:%i:%s') AS ${alias}`;

/**
 * Legacy MySQL text can hold NUL (0x00), which Postgres `text` rejects
 * (SQLSTATE 22021). Strips it from a string, or from every string value of a
 * row object; anything else (numbers, null, Date) passes through untouched.
 * Applied where source text enters the importer, so the canonical hash, the
 * classification and the rows written to Postgres all see the same values.
 */
export function semNul<T>(v: T): T {
  if (typeof v === 'string') return v.replaceAll('\u0000', '') as T;
  if (v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === 'string' ? semNul(x) : x])) as T;
  }
  return v;
}

async function rows<T>(conn: Connection, query: string, params: unknown[] = []): Promise<T[]> {
  // `query` (text protocol) keeps MySQL FLOATs as their shortest decimal text (38.79, not 38.790000915…).
  const [result] = await conn.query<RowDataPacket[]>(query, params);
  return (result as Record<string, unknown>[]).map((r) => semNul({ ...r })) as T[];
}

async function emLotes<T>(ids: number[], fn: (lote: number[]) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += 1000) out.push(...(await fn(ids.slice(i, i + 1000))));
  return out;
}

export interface LeituraLegado {
  pagamentos: PagamentoLegado[];
  pedidos: PedidoLegado[];
  vinculos: VinculoLegado[];
  perfis: PerfilLegado[];
  contas: ContaBancariaLegado[];
  tabelas: Record<string, number>;
  somasOrigem: Record<string, number>;
}

async function lerOrigem(conn: Connection): Promise<LeituraLegado> {
  await conn.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
  try {
    const antigos = await rows<Record<string, unknown>>(
      conn,
      `SELECT id, profiles_id AS profile_id, pagseguro_status AS payment_status, payment_type, price, eunenem_fee,
        pagseguro_price AS credit_card_fixed_fee, pagseguro_tax AS credit_card_variable_fee, expectedLiquidPayment,
        paid_amount AS amount_paid, payment_fixed_cost AS gateway_fixed_fee, payment_variable_cost AS gateway_variable_fee,
        stripe_order_id, ${DT('date_created', 'criado_em')}, name AS presenteador, products AS produtos,
        wishlists_id, list_product_id
       FROM wishlist_payments ORDER BY id`,
    );
    const novos = await rows<Record<string, unknown>>(
      conn,
      `SELECT id, profile_id, payment_status, payment_type, price, eunenem_fee, credit_card_fixed_fee,
        credit_card_variable_fee, expectedLiquidPayment, amount_paid, gateway_fixed_fee, gateway_variable_fee,
        stripe_order_id, withdraw_id, ${DT('date_created', 'criado_em')}, name AS presenteador, products AS produtos
       FROM new_wishlist_payments ORDER BY id`,
    );
    const pedidosAntigos = await rows<Record<string, unknown>>(
      conn,
      `SELECT withdraw_id AS id, profile_fk AS profile_id, amount, fee, status, platform,
        ${DT('withdraw_created', 'criado_em')}, ${DT('withdraw_modified', 'modificado_em')}
       FROM withdraw_requests ORDER BY withdraw_id`,
    );
    const pedidosNovos = await rows<Record<string, unknown>>(
      conn,
      `SELECT id, profile_id, amount, fee, status, platform,
        ${DT('date_created', 'criado_em')}, ${DT('date_modified', 'modificado_em')}
       FROM new_withdraw_requests ORDER BY id`,
    );
    const itensAntigos = await rows<{ withdraw_fk: number; wishlist_payment_fk: number }>(
      conn,
      'SELECT withdraw_fk, wishlist_payment_fk FROM withdraw_request_items ORDER BY withdraw_fk, wishlist_payment_fk',
    );
    const [contagem] = await rows<Record<string, number | string | null>>(
      conn,
      `SELECT
        (SELECT COUNT(*) FROM wishlist_payments) AS wishlist_payments,
        (SELECT COUNT(*) FROM new_wishlist_payments) AS new_wishlist_payments,
        (SELECT COUNT(*) FROM withdraw_requests) AS withdraw_requests,
        (SELECT COUNT(*) FROM new_withdraw_requests) AS new_withdraw_requests,
        (SELECT COUNT(*) FROM withdraw_request_items) AS withdraw_request_items,
        (SELECT COALESCE(SUM(amount), 0) FROM withdraw_requests) AS antiga_amount,
        (SELECT COALESCE(SUM(fee), 0) FROM withdraw_requests) AS antiga_fee,
        (SELECT COALESCE(SUM(amount), 0) FROM new_withdraw_requests) AS nova_amount,
        (SELECT COALESCE(SUM(fee), 0) FROM new_withdraw_requests) AS nova_fee,
        (SELECT COALESCE(SUM(paid_amount), 0) FROM wishlist_payments) AS antiga_amount_paid,
        (SELECT COALESCE(SUM(amount_paid), 0) FROM new_wishlist_payments) AS nova_amount_paid`,
    );
    if (!contagem) throw new Error('Contagem da origem vazia.');

    // Old-family gifts point at `products` directly (wishlists_id) or through list_products.
    const listProductIds = idsDe(antigos, 'list_product_id');
    const listProducts = await emLotes(listProductIds, (lote) =>
      rows<{ id: number; product_id: number }>(conn, 'SELECT id, product_id FROM list_products WHERE id IN (?) ORDER BY id', [lote]),
    );
    const produtoDaLista = new Map(listProducts.map((l) => [Number(l.id), Number(l.product_id)]));
    const productIds = [
      ...new Set([...idsDe(antigos, 'wishlists_id'), ...produtoDaLista.values()]),
    ].sort((a, b) => a - b);
    const produtos = await emLotes(productIds, (lote) =>
      rows<{ id: number; what: string | null }>(conn, 'SELECT id, what FROM products WHERE id IN (?) ORDER BY id', [lote]),
    );
    const nomeProduto = new Map(produtos.map((p) => [Number(p.id), p.what]));
    const produtoAntigo = (r: Record<string, unknown>): string | null => {
      const id = num(r.wishlists_id) ?? produtoDaLista.get(Number(r.list_product_id)) ?? null;
      return id === null ? null : (nomeProduto.get(id) ?? null);
    };

    const pagamentos: PagamentoLegado[] = [
      ...antigos.map((r) => toPagamento('antiga', r, produtoAntigo(r))),
      ...novos.map((r) => toPagamento('nova', r, null)),
    ];
    const pedidos: PedidoLegado[] = [
      ...pedidosAntigos.map((r) => toPedido('antiga', r)),
      ...pedidosNovos.map((r) => toPedido('nova', r)),
    ];
    const vinculos: VinculoLegado[] = [
      ...itensAntigos.map((i) => ({ familia: 'antiga' as const, pedidoId: i.withdraw_fk, pagamentoId: i.wishlist_payment_fk })),
      ...novos
        .filter((r) => r.withdraw_id !== null)
        .map((r) => ({ familia: 'nova' as const, pedidoId: Number(r.withdraw_id), pagamentoId: Number(r.id) })),
    ];

    const profileIds = [
      ...new Set([
        ...pagamentos.flatMap((p) => (p.profileId === null ? [] : [p.profileId])),
        ...pedidos.map((p) => p.profileId),
      ]),
    ].sort((a, b) => a - b);
    const perfis = await emLotes(profileIds, (lote) =>
      rows<PerfilLegado>(
        conn,
        `SELECT p.id, p.name, p.parent_name, p.parent_last_name, u.username AS email
         FROM profiles p LEFT JOIN persons pe ON pe.id = p.persons_id LEFT JOIN users u ON u.id = pe.users_id
         WHERE p.id IN (?) ORDER BY p.id`,
        [lote],
      ),
    ).then((ps) => ps.map((p) => ({ ...p, email: texto(p.email) })));
    const contas = await emLotes(profileIds, (lote) =>
      rows<ContaBancariaLegado>(
        conn,
        `SELECT profile_id_fk AS profile_id, bank_code_fk AS bank_code, agencia, agencia_dv, conta, conta_dv,
          type AS tipo, legal_name AS titular, document_number AS documento
         FROM bank_accounts WHERE profile_id_fk IN (?) ORDER BY profile_id_fk`,
        [lote],
      ),
    );

    const tabelas = {
      wishlist_payments: Number(contagem.wishlist_payments),
      new_wishlist_payments: Number(contagem.new_wishlist_payments),
      withdraw_requests: Number(contagem.withdraw_requests),
      new_withdraw_requests: Number(contagem.new_withdraw_requests),
      withdraw_request_items: Number(contagem.withdraw_request_items),
    };
    const lidas = {
      wishlist_payments: antigos.length,
      new_wishlist_payments: novos.length,
      withdraw_requests: pedidosAntigos.length,
      new_withdraw_requests: pedidosNovos.length,
      withdraw_request_items: itensAntigos.length,
    };
    const divergentes = Object.entries(tabelas).filter(([k, n]) => lidas[k as keyof typeof lidas] !== n);
    if (divergentes.length > 0) {
      throw new ParidadeImportError(divergentes.map(([k, n]) => `${k}: origem ${n}, lidas ${lidas[k as keyof typeof lidas]}`));
    }
    const somasOrigem = Object.fromEntries(
      ['antiga_amount', 'antiga_fee', 'nova_amount', 'nova_fee', 'antiga_amount_paid', 'nova_amount_paid'].map((k) => [
        k,
        Number(contagem[k]),
      ]),
    );
    return { pagamentos, pedidos, vinculos, perfis, contas, tabelas, somasOrigem };
  } finally {
    await conn.query('COMMIT');
  }
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
// semNul again: names decoded from the products JSON (escaped NULs) bypass the row boundary.
const str = (v: unknown): string | null => (v === null || v === undefined ? null : semNul(String(v)));
/** Trimmed text; blank ⇒ null. */
const texto = (v: unknown): string | null => {
  const t = str(v)?.trim();
  return t ? t : null;
};
const idsDe = (rs: Record<string, unknown>[], col: string) =>
  [...new Set(rs.flatMap((r) => (r[col] === null || r[col] === undefined ? [] : [Number(r[col])])))].sort((a, b) => a - b);

/**
 * Gift label from the payment's `products` JSON ([{ name, quantity }], as the
 * legacy checkout wrote it), else the old family's product (`products.what`).
 * Multiple items are joined with " + "; quantity > 1 is shown as "×N".
 */
export function descreverPresente(produtosJson: unknown, produtoFallback: string | null): string | null {
  let itens: unknown = produtosJson;
  if (typeof itens === 'string') {
    try {
      itens = JSON.parse(itens);
    } catch {
      itens = null;
    }
  }
  const nomes = Array.isArray(itens)
    ? itens.flatMap((i) => {
        const nome = texto((i as { name?: unknown } | null)?.name);
        if (!nome) return [];
        const qtd = Number((i as { quantity?: unknown }).quantity);
        return [Number.isInteger(qtd) && qtd > 1 ? `${nome} ×${qtd}` : nome];
      })
    : [];
  return nomes.length > 0 ? nomes.join(' + ') : texto(produtoFallback);
}

function toPagamento(familia: 'antiga' | 'nova', r: Record<string, unknown>, produto: string | null): PagamentoLegado {
  return {
    familia,
    id: Number(r.id),
    profileId: num(r.profile_id),
    paymentStatus: num(r.payment_status),
    paymentType: String(r.payment_type),
    price: num(r.price),
    eunenemFee: Number(r.eunenem_fee),
    creditCardFixedFee: num(r.credit_card_fixed_fee),
    creditCardVariableFee: num(r.credit_card_variable_fee),
    expectedLiquidPayment: Number(r.expectedLiquidPayment),
    amountPaid: Number(r.amount_paid),
    gatewayFixedFee: Number(r.gateway_fixed_fee),
    gatewayVariableFee: Number(r.gateway_variable_fee),
    stripeOrderId: str(r.stripe_order_id),
    criadoEm: str(r.criado_em),
    presente: descreverPresente(r.produtos, produto),
    presenteador: texto(r.presenteador),
  };
}

function toPedido(familia: 'antiga' | 'nova', r: Record<string, unknown>): PedidoLegado {
  return {
    familia,
    id: Number(r.id),
    profileId: Number(r.profile_id),
    amount: Number(r.amount),
    fee: Number(r.fee),
    status: String(r.status),
    platform: String(r.platform),
    criadoEm: String(r.criado_em),
    modificadoEm: String(r.modificado_em),
  };
}

function montarManifesto(
  leitura: LeituraLegado,
  c: SnapshotClassificado,
  contas: Map<number, ContaBancariaLegado>,
  perfis: Map<number, PerfilLegado>,
): Manifesto {
  const classesPagamento: Manifesto['classesPagamento'] = {};
  for (const p of c.pagamentos) {
    const k = `${p.familia}:${p.classe}`;
    const a = classesPagamento[k] ?? { n: 0, bruto: 0, liquido: 0 };
    classesPagamento[k] = { n: a.n + 1, bruto: a.bruto + p.brutoCents, liquido: a.liquido + p.liquidoCents };
  }
  const classesPedido: Manifesto['classesPedido'] = {};
  for (const p of c.pedidos) {
    const k = `${p.familia}:${p.classe}`;
    const a = classesPedido[k] ?? { n: 0, liquido: 0 };
    classesPedido[k] = { n: a.n + 1, liquido: a.liquido + p.liquidoCents };
  }
  const bens = [...c.beneficiarios.values()];
  return {
    versao: 1,
    tabelas: leitura.tabelas,
    somasOrigem: leitura.somasOrigem,
    classesPagamento: ordenar(classesPagamento),
    classesPedido: ordenar(classesPedido),
    beneficiarios: {
      n: bens.length,
      emRevisao: bens.filter((b) => b.emRevisao).length,
      semContaBancaria: bens.filter((b) => !contas.has(b.profileId)).length,
      saldoOriginal: bens.reduce((acc, b) => acc + b.saldoOriginalCents, 0),
      comEmail: bens.filter((b) => texto(perfis.get(b.profileId)?.email) !== null).length,
      aguardandoLiberacao: bens.reduce((acc, b) => acc + b.aguardandoLiberacaoCents, 0),
      aguardandoLiberacaoAntigo: bens.reduce((acc, b) => acc + b.aguardandoLiberacaoAntigoCents, 0),
    },
    pagamentosSemProfile: c.pagamentos.filter((p) => p.profileId === null).length,
    pagamentosAguardandoContados: c.pagamentos.filter((p) => p.aguardandoContado).length,
  };
}

function ordenar<T>(o: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
}

/** Source rows + the classification rules: a rule change must reclassify, never no-op. */
function hashCanonico(leitura: LeituraLegado, regras: object): string {
  const h = createHash('sha256');
  for (const parte of [leitura.pagamentos, leitura.pedidos, leitura.vinculos, leitura.perfis, leitura.contas, regras]) {
    h.update(JSON.stringify(parte));
    h.update('\n');
  }
  return h.digest('hex');
}

export interface OpcoesImport {
  origem: string;
  snapshotTomadoEm: Date;
  ator: string;
  /** Defaults to `REGRA_AGUARDANDO_LIBERACAO`; tests override it to prove a rule flip reclassifies. */
  regraAguardando?: RegraAguardandoLiberacao;
}

export async function importarSnapshotLegado(db: Database, conn: Connection, opts: OpcoesImport): Promise<ResultadoImport> {
  return gravarSnapshotLegado(db, await lerOrigem(conn), opts);
}

/** Classifies an already-read source and writes it to Postgres (idempotent, parity-checked). */
export async function gravarSnapshotLegado(db: Database, leitura: LeituraLegado, opts: OpcoesImport): Promise<ResultadoImport> {
  const contas = new Map(leitura.contas.map((c) => [Number(c.profile_id), c]));
  const perfis = new Map(leitura.perfis.map((p) => [Number(p.id), p]));
  const regraAguardando = opts.regraAguardando ?? REGRA_AGUARDANDO_LIBERACAO;
  const sha = hashCanonico(leitura, {
    regraAguardando,
    deduzirTaxaResgateNaoSolicitado: DEDUZIR_TAXA_RESGATE_NAO_SOLICITADO,
  });

  return db.transaction().execute(async (tx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtext('legado_resgates_import'))`.execute(tx);
    const existente = await tx
      .selectFrom('legado_snapshots')
      .select(['id', 'manifest'])
      .where('manifest_sha256', '=', sha)
      .executeTakeFirst();
    if (existente) {
      const ativo = await tx
        .selectFrom('legado_snapshots')
        .select('id')
        .orderBy('importado_em', 'desc')
        .orderBy('id', 'desc')
        .executeTakeFirst();
      if (ativo?.id !== existente.id) {
        // Same rows + rules as an older snapshot (e.g. a rule flipped and flipped back):
        // make it the active one again instead of silently keeping the other.
        await tx
          .updateTable('legado_saldos')
          .set((eb) => ({ versao: eb('versao', '+', 1) }))
          .execute();
        await tx
          .updateTable('legado_snapshots')
          .set({ importado_em: sql<Date>`greatest(now(), (SELECT max(importado_em) FROM legado_snapshots) + interval '1 microsecond')` })
          .where('id', '=', existente.id)
          .execute();
        await tx
          .insertInto('legado_auditoria')
          .values({
            ator: opts.ator,
            acao: 'reativar_snapshot',
            snapshot_id: existente.id,
            detalhes: JSON.stringify({ origem: opts.origem, manifestSha256: sha, anteriorAtivo: ativo?.id ?? null }),
          })
          .execute();
      }
      return { snapshotId: existente.id, jaImportado: true, manifest: existente.manifest as unknown as Manifesto };
    }

    // Activating a snapshot changes every balance: bump all lock-row versions so
    // any screen opened before this import gets CONFLICT. The row locks taken here
    // also serialize the import against in-flight registrations.
    await tx
      .updateTable('legado_saldos')
      .set((eb) => ({ versao: eb('versao', '+', 1) }))
      .execute();

    // Earlier owners of these payments (first owner wins; never overwritten).
    const chaves = [...new Set(leitura.pagamentos.filter((p) => p.profileId !== null).flatMap(chavesIdentidade))];
    const donosAnteriores = new Map<string, number>();
    for (const lote of chunks(chaves, 5000)) {
      const rows = await tx
        .selectFrom('legado_pagamento_donos')
        .select(['chave', 'legacy_profile_id'])
        .where('chave', 'in', lote)
        .execute();
      for (const r of rows) donosAnteriores.set(r.chave, r.legacy_profile_id);
    }
    const classificado = classificarSnapshot({ ...leitura, donosAnteriores, regraAguardando });
    const manifest = montarManifesto(leitura, classificado, contas, perfis);

    const snapshotId = randomUUID();
    await tx
      .insertInto('legado_snapshots')
      .values({
        id: snapshotId,
        manifest_sha256: sha,
        manifest: JSON.stringify(manifest),
        origem: opts.origem,
        snapshot_tomado_em: opts.snapshotTomadoEm,
        importado_por: opts.ator,
      })
      .execute();

    for (const lote of chunks(classificado.pagamentos)) {
      await tx
        .insertInto('legado_pagamentos')
        .values(
          lote.map((p) => ({
            snapshot_id: snapshotId,
            familia: p.familia,
            legacy_id: p.id,
            legacy_profile_id: p.profileId,
            payment_status: p.paymentStatus,
            payment_type: p.paymentType,
            price: p.price,
            eunenem_fee: p.eunenemFee,
            credit_card_fixed_fee: p.creditCardFixedFee,
            credit_card_variable_fee: p.creditCardVariableFee,
            expected_liquid_payment: p.expectedLiquidPayment,
            amount_paid: p.amountPaid,
            gateway_fixed_fee: p.gatewayFixedFee,
            gateway_variable_fee: p.gatewayVariableFee,
            stripe_order_id: p.stripeOrderId,
            criado_em: p.criadoEm,
            bruto_cents: p.brutoCents,
            liquido_cents: p.liquidoCents,
            classe: p.classe,
            motivos: [...p.motivos],
            presente: p.presente ?? null,
            presenteador: p.presenteador ?? null,
            aguardando_contado: p.aguardandoContado,
          })),
        )
        .execute();
    }
    for (const lote of chunks(classificado.pedidos)) {
      await tx
        .insertInto('legado_pedidos')
        .values(
          lote.map((p) => ({
            snapshot_id: snapshotId,
            familia: p.familia,
            legacy_id: p.id,
            legacy_profile_id: p.profileId,
            amount: p.amount,
            fee: p.fee,
            status: p.status,
            platform: p.platform,
            criado_em: p.criadoEm,
            modificado_em: p.modificadoEm,
            liquido_cents: p.liquidoCents,
            classe: p.classe,
            motivos: [...p.motivos],
          })),
        )
        .execute();
    }
    for (const lote of chunks(leitura.vinculos)) {
      await tx
        .insertInto('legado_pedido_itens')
        .values(
          lote.map((v) => ({
            snapshot_id: snapshotId,
            familia: v.familia,
            pedido_legacy_id: v.pedidoId,
            pagamento_legacy_id: v.pagamentoId,
          })),
        )
        .execute();
    }
    const beneficiarios = [...classificado.beneficiarios.values()];
    for (const lote of chunks(beneficiarios)) {
      await tx
        .insertInto('legado_beneficiarios')
        .values(
          lote.map((b) => {
            const perfil = perfis.get(b.profileId);
            const conta = contas.get(b.profileId);
            const responsavel = [perfil?.parent_name, perfil?.parent_last_name].filter(Boolean).join(' ');
            return {
              snapshot_id: snapshotId,
              legacy_profile_id: b.profileId,
              nome: perfil?.name ?? null,
              nome_responsavel: responsavel || null,
              email: texto(perfil?.email),
              tem_conta_bancaria: conta !== undefined,
              banco_codigo: conta ? Number(conta.bank_code) : null,
              agencia: conta?.agencia ?? null,
              agencia_dv: conta?.agencia_dv ?? null,
              conta: conta?.conta ?? null,
              conta_dv: conta?.conta_dv ?? null,
              tipo_conta: conta?.tipo ?? null,
              titular: conta?.titular ?? null,
              documento: conta?.documento ?? null,
              bruto_cents: b.brutoCents,
              liquido_solicitado_cents: b.liquidoSolicitadoCents,
              liquido_disponivel_cents: b.liquidoDisponivelCents,
              taxa_resgate_cents: b.taxaResgateCents,
              saldo_original_cents: b.saldoOriginalCents,
              transferido_legado_cents: b.transferidoLegadoCents,
              aguardando_liberacao_cents: b.aguardandoLiberacaoCents,
              aguardando_liberacao_antigo_cents: b.aguardandoLiberacaoAntigoCents,
              em_revisao: b.emRevisao,
              motivos: [...b.motivos],
              fingerprint_financeiro: b.fingerprintFinanceiro,
            };
          }),
        )
        .execute();
      await tx
        .insertInto('legado_saldos')
        .values(lote.map((b) => ({ legacy_profile_id: b.profileId })))
        .onConflict((oc) => oc.column('legacy_profile_id').doNothing())
        .execute();
    }

    const novosDonos = leitura.pagamentos.flatMap((p) =>
      p.profileId === null
        ? []
        : chavesIdentidade(p)
            .filter((chave) => !donosAnteriores.has(chave))
            .map((chave) => ({ chave, legacy_profile_id: p.profileId as number, snapshot_id: snapshotId })),
    );
    for (const lote of chunks(novosDonos)) {
      await tx
        .insertInto('legado_pagamento_donos')
        .values(lote)
        .onConflict((oc) => oc.column('chave').doNothing())
        .execute();
    }

    await verificarParidade(tx, snapshotId, manifest);

    await tx
      .insertInto('legado_auditoria')
      .values({
        ator: opts.ator,
        acao: 'importar_snapshot',
        snapshot_id: snapshotId,
        detalhes: JSON.stringify({ origem: opts.origem, manifestSha256: sha, ...manifest }),
      })
      .execute();
    return { snapshotId, jaImportado: false, manifest };
  });
}

function chunks<T>(items: readonly T[], size = 500): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Recomputes the manifest's aggregates from what landed in Postgres; throws on any mismatch. */
export async function verificarParidade(db: Database, snapshotId: string, manifest: Manifesto): Promise<void> {
  const div: string[] = [];
  const eq = (nome: string, esperado: number, obtido: number) => {
    if (esperado !== obtido) div.push(`${nome}: esperado ${esperado}, obtido ${obtido}`);
  };
  const [t] = (
    await sql<Record<string, string>>`
    SELECT
      (SELECT count(*) FROM legado_pagamentos WHERE snapshot_id = ${snapshotId} AND familia = 'antiga')::text AS wishlist_payments,
      (SELECT count(*) FROM legado_pagamentos WHERE snapshot_id = ${snapshotId} AND familia = 'nova')::text AS new_wishlist_payments,
      (SELECT count(*) FROM legado_pedidos WHERE snapshot_id = ${snapshotId} AND familia = 'antiga')::text AS withdraw_requests,
      (SELECT count(*) FROM legado_pedidos WHERE snapshot_id = ${snapshotId} AND familia = 'nova')::text AS new_withdraw_requests,
      (SELECT count(*) FROM legado_pedido_itens WHERE snapshot_id = ${snapshotId} AND familia = 'antiga')::text AS withdraw_request_items,
      (SELECT coalesce(sum(amount), 0) FROM legado_pedidos WHERE snapshot_id = ${snapshotId} AND familia = 'antiga')::text AS antiga_amount,
      (SELECT coalesce(sum(fee), 0) FROM legado_pedidos WHERE snapshot_id = ${snapshotId} AND familia = 'antiga')::text AS antiga_fee,
      (SELECT coalesce(sum(amount), 0) FROM legado_pedidos WHERE snapshot_id = ${snapshotId} AND familia = 'nova')::text AS nova_amount,
      (SELECT coalesce(sum(fee), 0) FROM legado_pedidos WHERE snapshot_id = ${snapshotId} AND familia = 'nova')::text AS nova_fee,
      (SELECT coalesce(sum(amount_paid), 0) FROM legado_pagamentos WHERE snapshot_id = ${snapshotId} AND familia = 'antiga')::text AS antiga_amount_paid,
      (SELECT coalesce(sum(amount_paid), 0) FROM legado_pagamentos WHERE snapshot_id = ${snapshotId} AND familia = 'nova')::text AS nova_amount_paid
  `.execute(db)
  ).rows;
  if (!t) throw new ParidadeImportError(['consulta de paridade vazia']);
  for (const [k, n] of Object.entries(manifest.tabelas)) eq(k, n, Number(t[k]));
  for (const [k, n] of Object.entries(manifest.somasOrigem)) eq(k, n, Number(t[k]));

  const pg = await sql<{ k: string; n: string; bruto: string; liquido: string }>`
    SELECT familia || ':' || classe AS k, count(*)::text AS n, sum(bruto_cents)::text AS bruto, sum(liquido_cents)::text AS liquido
    FROM legado_pagamentos WHERE snapshot_id = ${snapshotId} GROUP BY 1
  `.execute(db);
  const pgPag = new Map(pg.rows.map((r) => [r.k, r]));
  for (const k of new Set([...Object.keys(manifest.classesPagamento), ...pgPag.keys()])) {
    const m = manifest.classesPagamento[k] ?? { n: 0, bruto: 0, liquido: 0 };
    const r = pgPag.get(k);
    eq(`pagamentos ${k} n`, m.n, Number(r?.n ?? 0));
    eq(`pagamentos ${k} bruto`, m.bruto, Number(r?.bruto ?? 0));
    eq(`pagamentos ${k} liquido`, m.liquido, Number(r?.liquido ?? 0));
  }
  const pd = await sql<{ k: string; n: string; liquido: string }>`
    SELECT familia || ':' || classe AS k, count(*)::text AS n, sum(liquido_cents)::text AS liquido
    FROM legado_pedidos WHERE snapshot_id = ${snapshotId} GROUP BY 1
  `.execute(db);
  const pgPed = new Map(pd.rows.map((r) => [r.k, r]));
  for (const k of new Set([...Object.keys(manifest.classesPedido), ...pgPed.keys()])) {
    const m = manifest.classesPedido[k] ?? { n: 0, liquido: 0 };
    const r = pgPed.get(k);
    eq(`pedidos ${k} n`, m.n, Number(r?.n ?? 0));
    eq(`pedidos ${k} liquido`, m.liquido, Number(r?.liquido ?? 0));
  }
  const [b] = (
    await sql<{
      n: string;
      em_revisao: string;
      sem_conta: string;
      saldo: string;
      com_email: string;
      aguardando: string;
      aguardando_antigo: string;
      pagamentos_aguardando_contados: string;
    }>`
    SELECT count(*)::text AS n, count(*) FILTER (WHERE em_revisao)::text AS em_revisao,
      count(*) FILTER (WHERE NOT tem_conta_bancaria)::text AS sem_conta, coalesce(sum(saldo_original_cents), 0)::text AS saldo,
      count(*) FILTER (WHERE email IS NOT NULL)::text AS com_email,
      coalesce(sum(aguardando_liberacao_cents), 0)::text AS aguardando,
      coalesce(sum(aguardando_liberacao_antigo_cents), 0)::text AS aguardando_antigo,
      (SELECT count(*) FROM legado_pagamentos WHERE snapshot_id = ${snapshotId} AND aguardando_contado)::text
        AS pagamentos_aguardando_contados
    FROM legado_beneficiarios WHERE snapshot_id = ${snapshotId}
  `.execute(db)
  ).rows;
  eq('beneficiarios n', manifest.beneficiarios.n, Number(b?.n));
  eq('beneficiarios emRevisao', manifest.beneficiarios.emRevisao, Number(b?.em_revisao));
  eq('beneficiarios semContaBancaria', manifest.beneficiarios.semContaBancaria, Number(b?.sem_conta));
  eq('beneficiarios saldoOriginal', manifest.beneficiarios.saldoOriginal, Number(b?.saldo));
  eq('beneficiarios comEmail', manifest.beneficiarios.comEmail, Number(b?.com_email));
  eq('beneficiarios aguardandoLiberacao', manifest.beneficiarios.aguardandoLiberacao, Number(b?.aguardando));
  eq('beneficiarios aguardandoLiberacaoAntigo', manifest.beneficiarios.aguardandoLiberacaoAntigo, Number(b?.aguardando_antigo));
  eq('pagamentosAguardandoContados', manifest.pagamentosAguardandoContados, Number(b?.pagamentos_aguardando_contados));
  if (div.length > 0) throw new ParidadeImportError(div);
}
