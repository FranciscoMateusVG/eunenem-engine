import { sql } from "kysely";
import type { Database } from "../../../src/adapters/database.js";
import { PROVIDER_FEES_SINCE } from "../../../src/use-cases/pagamentos/provider-fee-sync.js";
import {
  agregarDespesas,
  type ContagemCobertura,
  contarCobertura,
  type DespesasAgregado,
  type DiaCobertura,
  type DiaDespesas,
  type ProvedorDespesa,
  type StatusTarifa,
  type ValoresDespesas,
  valoresDoIntervalo,
} from "../pages/lib/despesasPainel.js";
import {
  cobrancasManuais,
  diasManuais,
  diasRecorrentesRateados,
  type Recorrencia,
} from "../pages/lib/despesasManuais.js";
import { gradePainel, type Intervalo } from "../pages/lib/receitaPainel.js";
import {
  addDays,
  addMonthsToMonthStart,
  localDateInSaoPaulo,
  RECEITA_TIMEZONE,
} from "../pages/lib/receitaPeriodo.js";
import { carregarDespesasManuais } from "./admin-despesas-manuais.js";
import { emSnapshotDeLeitura } from "./admin-receita.js";

/**
 * Admin read model — Despesas (aperture-5qoz0 PR3).
 *
 * O QUE É: tarifas de processamento OBSERVADAS no provedor
 * (`provider_fee_events`, gravadas pelo sync do PR1/PR2), datadas pelo débito
 * (`occurred_at`), em dias locais de São Paulo e na mesma grade da Receita 1b.
 *
 * O QUE NÃO É: estimativa. Pagamento sem tarifa observada não vira R$ 0 —
 * aparece pendente/falho, exceto franquia Inter observada após scan OK e 72h.
 * Nenhuma chamada a provedor.
 *
 * ESCOPO: evento com `payment_id` só conta se o pagamento resolve para uma
 * campanha DESTA plataforma. Evento sem `payment_id` (ex.: tarifa Inter sem
 * endToEndId correspondente) fica FORA do total, mas é devolvido à parte
 * (`naoVinculadas`) para nada ficar invisível; a plataforma dele não é
 * provável.
 *
 * COBERTURA (por pagamento elegível, datado pelo dia do PAGAMENTO):
 *   Stripe — status do `provider_fee_sync`; sem linha de sync = pendente.
 *   Inter — tarifa vinculada tem precedência. Scan OK da conta + 72h desde
 *            pagamento + E2E válido sem tarifa: zero observado (franquia).
 *            É derivado, não grava evento fictício; tarifa posterior substitui.
 *            Scan esgotado com erro = falha; demais casos = pendente.
 * Cada bucket exibido (KPIs, meses, semanas) recebe a sua contagem.
 *
 * MANUAIS (aperture-0ngn4): despesas recorrentes/manuais cadastradas no
 * admin (`despesas_manuais`), série própria `manualCents`, sempre confirmada
 * e incluída em `totalCents`. Ocorrência só conta quando o dia de cobrança já
 * chegou (≤ hoje em SP). Ver `admin-despesas-manuais.ts`.
 *
 * SNAPSHOT ÚNICO: as consultas (dias, total independente, cobertura,
 * últimas leituras) rodam na mesma transação REPEATABLE READ + READ ONLY.
 */

/** Data local (SP) a partir da qual o sync coleta tarifas. */
export const DESPESAS_DESDE = localDateInSaoPaulo(PROVIDER_FEES_SINCE);

/**
 * Mesmo universo que `ProviderFeeSync` considera elegível (PR1). O teste de
 * integração compara as contagens com o dry-run do sync para travar isso.
 */
function stripeElegivel(platformId: string) {
  return sql`p.intencao_metodo = 'credit_card'
    AND p.status IN ('aprovado', 'estornado')
    AND p.criado_em >= ${PROVIDER_FEES_SINCE}
    AND p.transacao_externa ->> 'provedor' = 'stripe'
    AND EXISTS (
      SELECT 1 FROM campanhas c
      WHERE c.id = p.intencao_id_campanha AND c.id_plataforma = ${platformId}::uuid
    )`;
}

/** Pagamentos PIX recebidos pelo Inter, no universo do `InterFeeSync` (PR2). */
function interElegivel(platformId: string) {
  return sql`p.intencao_metodo = 'pix'
    AND p.status IN ('aprovado', 'estornado')
    AND p.criado_em >= ${PROVIDER_FEES_SINCE}
    AND p.transacao_externa ->> 'provedor' = 'inter'
    AND EXISTS (
      SELECT 1 FROM campanhas c
      WHERE c.id = p.intencao_id_campanha AND c.id_plataforma = ${platformId}::uuid
    )`;
}

function corte(data: string) {
  return sql`((${data}::date)::timestamp AT TIME ZONE ${sql.lit(RECEITA_TIMEZONE)})`;
}

/** Eventos da janela: vinculados à plataforma OU sem vínculo nenhum. */
function eventosDaJanela(platformId: string, de: string, ate: string) {
  return sql`(
    SELECT
      e.id,
      e.payment_id,
      e.provider,
      e.amount_cents,
      e.occurred_at,
      (e.payment_id IS NOT NULL) AS vinculada
    FROM provider_fee_events e
    LEFT JOIN pagamentos p ON p.id = e.payment_id
    LEFT JOIN campanhas c
      ON c.id = p.intencao_id_campanha
     AND c.id_plataforma = ${platformId}
    WHERE e.occurred_at >= ${corte(de)}
      AND e.occurred_at < ${corte(ate)}
      AND (e.payment_id IS NULL OR c.id IS NOT NULL)
  )`;
}

const SOMAS = sql`
  COALESCE(SUM(e.amount_cents) FILTER (WHERE e.vinculada AND e.provider = 'stripe'), 0)::bigint
    AS stripe,
  COALESCE(SUM(e.amount_cents) FILTER (WHERE e.vinculada AND e.provider = 'inter'), 0)::bigint
    AS inter,
  COUNT(*) FILTER (WHERE NOT e.vinculada) AS nao_vinculadas_n,
  COALESCE(SUM(e.amount_cents) FILTER (WHERE NOT e.vinculada), 0)::bigint
    AS nao_vinculadas`;

interface SomasRow {
  stripe: string | number;
  inter: string | number;
  nao_vinculadas_n: string | number;
  nao_vinculadas: string | number;
}

function naoNegativo(value: string | number | null | undefined, campo: string): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (value === null || value === undefined || !Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`admin_despesas_valor_invalido:${campo}`);
  }
  return parsed;
}

function toDia(row: SomasRow & { dia: string }): DiaDespesas {
  return {
    dia: row.dia,
    stripeCents: naoNegativo(row.stripe, "dia.stripe"),
    interCents: naoNegativo(row.inter, "dia.inter"),
    naoVinculadas: naoNegativo(row.nao_vinculadas_n, "dia.nao_vinculadas_n"),
    naoVinculadasCents: naoNegativo(row.nao_vinculadas, "dia.nao_vinculadas"),
  };
}

function toProvedor(value: string): ProvedorDespesa {
  if (value === "stripe" || value === "inter") return value;
  throw new Error("admin_despesas_provedor_invalido");
}

function toStatus(value: string): StatusTarifa {
  if (value === "confirmed" || value === "failed" || value === "no_fee") return value;
  return "pending";
}

/** Tarifas da plataforma somadas por dia local de SP (débito), em [de, ate). */
async function lerDias(trx: Database, platformId: string, intervalo: Intervalo) {
  const diasRes = await sql<SomasRow & { dia: string }>`
    SELECT
      to_char(e.occurred_at AT TIME ZONE ${sql.lit(RECEITA_TIMEZONE)}, 'YYYY-MM-DD') AS dia,
      ${SOMAS}
    FROM ${eventosDaJanela(platformId, intervalo.de, intervalo.ate)} e
    GROUP BY 1
    ORDER BY 1
  `.execute(trx);
  return diasRes.rows.map(toDia);
}

/**
 * Status da tarifa de CADA pagamento elegível, datado pelo dia do pagamento
 * (SP). Fonte única da cobertura: o painel conta isto por dia; o detalhe do
 * mês (aperture-r6725) lista os que ainda não têm tarifa.
 */
function coberturaPorPagamento(platformId: string, now: Date, interConta: string | null) {
  return sql`(
    SELECT
      p.id AS payment_id,
      'stripe' AS provedor,
      to_char(p.criado_em AT TIME ZONE ${sql.lit(RECEITA_TIMEZONE)}, 'YYYY-MM-DD') AS dia,
      p.criado_em,
      COALESCE(s.status, 'pending') AS status
    FROM pagamentos p
    LEFT JOIN provider_fee_sync s ON s.payment_id = p.id
    WHERE ${stripeElegivel(platformId)}
    UNION ALL
    SELECT
      p.id AS payment_id,
      'inter' AS provedor,
      to_char(p.criado_em AT TIME ZONE ${sql.lit(RECEITA_TIMEZONE)}, 'YYYY-MM-DD') AS dia,
      p.criado_em,
      CASE
        WHEN EXISTS (
          SELECT 1 FROM provider_fee_events e
          WHERE e.payment_id = p.id AND e.provider = 'inter'
        ) THEN 'confirmed'
        WHEN p.criado_em <= ${now}::timestamptz - interval '72 hours'
          AND p.intencao_e2e_external_ref ~ '^[A-Za-z0-9]{32}$'
          AND EXISTS (
            SELECT 1 FROM provider_fee_inter_scans x
            WHERE x.account_ref = ${interConta}
              AND x.day = (p.criado_em AT TIME ZONE ${sql.lit(RECEITA_TIMEZONE)})::date
              AND x.last_success_at IS NOT NULL AND x.last_reason IS NULL
          )
          AND NOT EXISTS (
            SELECT 1 FROM provider_fee_events e
            WHERE e.provider = 'inter' AND e.account_ref = ${interConta}
              AND e.matching_ref = p.intencao_e2e_external_ref
          ) THEN 'no_fee'
        WHEN EXISTS (
          SELECT 1 FROM provider_fee_inter_scans x
          WHERE x.account_ref = ${interConta}
            AND x.day = (p.criado_em AT TIME ZONE ${sql.lit(RECEITA_TIMEZONE)})::date
            AND x.attempts >= 8 AND x.last_reason IS NOT NULL
        ) THEN 'failed'
        ELSE 'pending'
      END AS status
    FROM pagamentos p
    WHERE ${interElegivel(platformId)}
  )`;
}

/** Contagens de cobertura por (provedor, dia, status), desde o início. */
async function lerCobertura(
  trx: Database,
  platformId: string,
  now: Date,
  interConta: string | null,
): Promise<DiaCobertura[]> {
  const coberturaRes = await sql<{
    provedor: string;
    dia: string;
    status: string;
    pagamentos: string | number;
  }>`
    SELECT c.provedor, c.dia, c.status, COUNT(*) AS pagamentos
    FROM ${coberturaPorPagamento(platformId, now, interConta)} c
    GROUP BY c.provedor, c.dia, c.status
  `.execute(trx);
  return coberturaRes.rows.map((row) => ({
    dia: row.dia,
    provedor: toProvedor(row.provedor),
    status: toStatus(row.status),
    pagamentos: naoNegativo(row.pagamentos, "cobertura.pagamentos"),
  }));
}

export interface CoberturaDespesas {
  /** Todos os elegíveis desde `desde` (a coleta começa aí). */
  readonly desdeInicio: ContagemCobertura;
  readonly desde: string;
  /** Última tentativa/scan bem-sucedido ou observação gravada. */
  readonly ultimaLeituraEm: Date | null;
}

export interface DespesasPainel extends DespesasAgregado {
  readonly snapshotAt: Date;
  readonly timezone: typeof RECEITA_TIMEZONE;
  readonly hoje: string;
  readonly janela: { readonly de: string; readonly ate: string };
  readonly cobertura: { readonly stripe: CoberturaDespesas; readonly inter: CoberturaDespesas };
  /** SUM independente da janela − soma dos dias. Exibir quando ≠ 0. */
  readonly diferencaConciliacao: {
    readonly stripeCents: number;
    readonly interCents: number;
    readonly naoVinculadasCents: number;
  };
}

function maisRecente(...datas: readonly (Date | string | null | undefined)[]): Date | null {
  let max: Date | null = null;
  for (const d of datas) {
    if (!d) continue;
    const data = new Date(d);
    if (!max || data > max) max = data;
  }
  return max;
}

export async function loadDespesasPainel(
  db: Database,
  input: {
    readonly platformId: string;
    readonly now: Date;
    /**
     * Conta Inter que o sync lê (`deps.interFeeAccountRef`). Scans e leituras
     * de outra conta não entram na cobertura; null (sem credenciais) ⇒ nenhum
     * scan conta: nada vira falha nem leitura, o não confirmado é pendente.
     */
    readonly interAccountRef: string | null;
  },
): Promise<DespesasPainel> {
  const { platformId } = input;
  // NULL nunca é igual a nada em SQL: sem conta, nenhum scan casa.
  const interConta = input.interAccountRef;
  const grade = gradePainel(localDateInSaoPaulo(input.now));
  const { janela } = grade;

  return emSnapshotDeLeitura(db, async (trx, snapshotAt) => {
    const dias = await lerDias(trx, platformId, janela);

    const totalRes = await sql<SomasRow>`
      SELECT ${SOMAS} FROM ${eventosDaJanela(platformId, janela.de, janela.ate)} e
    `.execute(trx);
    const total = totalRes.rows[0];
    if (!total) throw new Error("admin_despesas_total_sem_linha");

    const diasCobertura = await lerCobertura(trx, platformId, input.now, interConta);
    const cadastros = await carregarDespesasManuais(trx, platformId);
    const intervaloReal = {
      de: janela.de,
      // Cobrança futura ainda não é despesa.
      ate: addDays(grade.hoje, 1) < janela.ate ? addDays(grade.hoje, 1) : janela.ate,
    };
    const manuais = diasManuais(cadastros, intervaloReal);
    const semanaManuais = [
      ...diasManuais(cadastros.filter(d => d.recorrencia === "unica"), intervaloReal),
      ...diasRecorrentesRateados(cadastros, janela, grade.hoje).filter(d => d.dia <= grade.hoje),
    ];
    const metas = diasRecorrentesRateados(cadastros, janela);
    const agregado = agregarDespesas(grade, dias, diasCobertura, manuais, semanaManuais, metas);

    const leiturasRes = await sql<{
      stripe_sync_em: Date | null;
      stripe_observado_em: Date | null;
      inter_scan_em: Date | null;
      inter_observado_em: Date | null;
    }>`
      SELECT
        (SELECT MAX(s.updated_at) FROM provider_fee_sync s
          JOIN pagamentos p ON p.id = s.payment_id
          WHERE ${stripeElegivel(platformId)}) AS stripe_sync_em,
        (SELECT MAX(e.observed_at) FROM provider_fee_events e
          JOIN pagamentos p ON p.id = e.payment_id
          JOIN campanhas c ON c.id = p.intencao_id_campanha AND c.id_plataforma = ${platformId}
          WHERE e.provider = 'stripe') AS stripe_observado_em,
        (SELECT MAX(x.last_success_at) FROM provider_fee_inter_scans x
          WHERE x.account_ref = ${interConta}) AS inter_scan_em,
        (SELECT MAX(e.observed_at) FROM provider_fee_events e
          WHERE e.provider = 'inter' AND e.account_ref = ${interConta}) AS inter_observado_em
    `.execute(trx);
    const leituras = leiturasRes.rows[0];

    return {
      ...agregado,
      snapshotAt,
      timezone: RECEITA_TIMEZONE,
      hoje: grade.hoje,
      janela,
      cobertura: {
        stripe: {
          desdeInicio: contarCobertura(diasCobertura, "stripe"),
          desde: DESPESAS_DESDE,
          ultimaLeituraEm: maisRecente(leituras?.stripe_sync_em, leituras?.stripe_observado_em),
        },
        inter: {
          desdeInicio: contarCobertura(diasCobertura, "inter"),
          desde: DESPESAS_DESDE,
          ultimaLeituraEm: maisRecente(leituras?.inter_scan_em, leituras?.inter_observado_em),
        },
      },
      diferencaConciliacao: {
        stripeCents: naoNegativo(total.stripe, "total.stripe") - agregado.somaDosDias.stripeCents,
        interCents: naoNegativo(total.inter, "total.inter") - agregado.somaDosDias.interCents,
        naoVinculadasCents:
          naoNegativo(total.nao_vinculadas, "total.nao_vinculadas") -
          agregado.somaDosDias.naoVinculadasCents,
      },
    };
  });
}

// ────────────────────────────────────────────────────────────────────
//  Detalhe de um mês (aperture-r6725)
// ────────────────────────────────────────────────────────────────────

export class DespesasMesFuturo extends Error {}

/** Uma tarifa observada, datada pelo débito (dia local de SP). */
export interface TarifaDoMes {
  readonly id: string;
  readonly provedor: ProvedorDespesa;
  readonly dia: string;
  readonly ocorridaEm: Date;
  readonly valorCents: number;
  /** Null só nas não vinculadas. */
  readonly idPagamento: string | null;
  /** Dia (SP) do pagamento vinculado. */
  readonly pagamentoDia: string | null;
}

/** Pagamento do mês (pela data do pagamento) cuja tarifa não foi observada. */
export interface PagamentoSemTarifa {
  readonly idPagamento: string;
  readonly dia: string;
  readonly criadoEm: Date;
  readonly status: Exclude<StatusTarifa, "confirmed">;
}

export interface CobrancaManualDoMes {
  readonly despesaId: string;
  readonly nome: string;
  readonly categoria: string | null;
  readonly recorrencia: Recorrencia;
  readonly dia: string;
  readonly valorCents: number;
  readonly nota: string | null;
}

export interface DespesasDoMes {
  readonly snapshotAt: Date;
  readonly hoje: string;
  /** "YYYY-MM". */
  readonly mes: string;
  /** Primeiro mês com dado possível e o mês corrente, "YYYY-MM". */
  readonly limites: { readonly primeiroMes: string; readonly ultimoMes: string };
  /** O mesmo cálculo da barra "Por mês" (e do card, no mês corrente). */
  readonly resumo: Intervalo & ValoresDespesas;
  readonly stripe: {
    readonly tarifas: readonly TarifaDoMes[];
    readonly semTarifa: readonly PagamentoSemTarifa[];
  };
  readonly inter: {
    readonly tarifas: readonly TarifaDoMes[];
    readonly semTarifa: readonly PagamentoSemTarifa[];
  };
  readonly manuais: readonly CobrancaManualDoMes[];
  /** Fora do total, como no painel. */
  readonly naoVinculadas: readonly TarifaDoMes[];
}

/**
 * Despesas de UM mês, discriminadas. LEITURA PURA, no mesmo snapshot.
 *
 * O resumo reaproveita os leitores do painel (`lerDias`, `lerCobertura`,
 * `diasManuais`) e o mesmo `valoresDoIntervalo`: é o número da barra do mês.
 * Os itens vêm das MESMAS fontes (`eventosDaJanela`, `coberturaPorPagamento`,
 * `cobrancasManuais`), por isso somam exatamente o resumo.
 */
export async function loadDespesasDoMes(
  db: Database,
  input: {
    readonly platformId: string;
    readonly now: Date;
    readonly interAccountRef: string | null;
    /** "YYYY-MM". */
    readonly mes: string;
  },
): Promise<DespesasDoMes> {
  const { platformId, mes } = input;
  const interConta = input.interAccountRef;
  const hoje = localDateInSaoPaulo(input.now);
  const ultimoMes = hoje.slice(0, 7);
  if (mes > ultimoMes) throw new DespesasMesFuturo("mes_futuro");
  const intervalo = { de: `${mes}-01`, ate: addMonthsToMonthStart(`${mes}-01`, 1) };
  // Cobrança manual futura ainda não é despesa (mesma regra do painel).
  const amanha = addDays(hoje, 1);
  const intervaloManual = {
    de: intervalo.de,
    ate: amanha < intervalo.ate ? amanha : intervalo.ate,
  };

  return emSnapshotDeLeitura(db, async (trx, snapshotAt) => {
    const dias = await lerDias(trx, platformId, intervalo);
    const diasCobertura = await lerCobertura(trx, platformId, input.now, interConta);
    const cadastros = await carregarDespesasManuais(trx, platformId);
    const cobrancas = cobrancasManuais(cadastros, intervaloManual);
    const manuais = diasManuais(cadastros, intervaloManual);
    const resumo = valoresDoIntervalo(intervalo, dias, diasCobertura, manuais);

    const tarifasRes = await sql<{
      id: string;
      provider: string;
      amount_cents: string | number;
      occurred_at: Date;
      payment_id: string | null;
      vinculada: boolean;
      dia: string;
      pagamento_dia: string | null;
    }>`
      SELECT
        e.id, e.provider, e.amount_cents, e.occurred_at, e.payment_id, e.vinculada,
        to_char(e.occurred_at AT TIME ZONE ${sql.lit(RECEITA_TIMEZONE)}, 'YYYY-MM-DD') AS dia,
        to_char(p.criado_em AT TIME ZONE ${sql.lit(RECEITA_TIMEZONE)}, 'YYYY-MM-DD')
          AS pagamento_dia
      FROM ${eventosDaJanela(platformId, intervalo.de, intervalo.ate)} e
      LEFT JOIN pagamentos p ON p.id = e.payment_id
      ORDER BY e.occurred_at, e.id
    `.execute(trx);
    const tarifas: TarifaDoMes[] = tarifasRes.rows.map((r) => ({
      id: r.id,
      provedor: toProvedor(r.provider),
      dia: r.dia,
      ocorridaEm: new Date(r.occurred_at),
      valorCents: naoNegativo(r.amount_cents, "item.amount_cents"),
      idPagamento: r.vinculada ? r.payment_id : null,
      pagamentoDia: r.vinculada ? r.pagamento_dia : null,
    }));

    const semTarifaRes = await sql<{
      payment_id: string;
      provedor: string;
      dia: string;
      criado_em: Date;
      status: string;
    }>`
      SELECT c.payment_id, c.provedor, c.dia, c.criado_em, c.status
      FROM ${coberturaPorPagamento(platformId, input.now, interConta)} c
      WHERE c.status <> 'confirmed' AND c.dia >= ${intervalo.de} AND c.dia < ${intervalo.ate}
      ORDER BY c.criado_em, c.payment_id
    `.execute(trx);
    const semTarifa = semTarifaRes.rows.map((r) => {
      const status = toStatus(r.status);
      if (status === "confirmed") throw new Error("admin_despesas_mes_status_invalido");
      return {
        provedor: toProvedor(r.provedor),
        item: {
          idPagamento: r.payment_id,
          dia: r.dia,
          criadoEm: new Date(r.criado_em),
          status,
        } satisfies PagamentoSemTarifa,
      };
    });

    const inicios = cadastros
      .map((d) => d.inicio ?? d.data)
      .filter((d): d is string => d !== null);
    const primeiroMes = [DESPESAS_DESDE, ...inicios].sort()[0]?.slice(0, 7) ?? ultimoMes;

    const doProvedor = (provedor: ProvedorDespesa) => ({
      tarifas: tarifas.filter((t) => t.idPagamento !== null && t.provedor === provedor),
      semTarifa: semTarifa.filter((s) => s.provedor === provedor).map((s) => s.item),
    });

    return {
      snapshotAt,
      hoje,
      mes,
      limites: { primeiroMes: primeiroMes < ultimoMes ? primeiroMes : ultimoMes, ultimoMes },
      resumo,
      stripe: doProvedor("stripe"),
      inter: doProvedor("inter"),
      manuais: cobrancas.map((c) => ({
        despesaId: c.despesa.id,
        nome: c.despesa.nome,
        categoria: c.despesa.categoria,
        recorrencia: c.despesa.recorrencia,
        dia: c.dia,
        valorCents: c.valorCents,
        nota: c.nota,
      })),
      naoVinculadas: tarifas.filter((t) => t.idPagamento === null),
    };
  });
}
