import { PixCobrancaE2eIdSchema } from '../../adapters/pagamentos/pix-cobranca-devolucao-repository.js';
import type {
  MovimentoPixExtrato,
  PixExtratoReader,
} from '../../adapters/pagamentos/pix-extrato-reader.js';

/**
 * aperture-s7njl — statement (extrato) evidence for Inter PIX cobs.
 *
 * Shared by the scheduled reconciler (before rejecting an expired ATIVA cob)
 * and by the admin "Conciliar com extrato" recovery of payments that were
 * already rejected as ATIVA_EXPIRADA.
 *
 * Inter rate-limits `extrato/completo` hard (HTTP 429 after ~10 calls even
 * with 2s spacing), so the statement is read in as FEW range queries as
 * possible: all windows of one call are merged into a single BRT date range
 * (split only beyond {@link MAX_DIAS_POR_CONSULTA}), ranges are read
 * sequentially with {@link INTERVALO_ENTRE_CONSULTAS_MS} pacing, and the first
 * failure stops the walk — every window not yet covered is `inconclusivo`,
 * never `ausente`.
 */

/** Slack around the cob window for clock skew and statement booking time. */
export const MARGEM_JANELA_EXTRATO_MS = 60 * 60 * 1000;
/** Longest BRT date range read by one statement query. */
export const MAX_DIAS_POR_CONSULTA = 31;
/** Pause between two range queries of the same call (Inter 429s bursts). */
export const INTERVALO_ENTRE_CONSULTAS_MS = 8_000;

const DIA_MS = 24 * 60 * 60 * 1000;
const BRT_OFFSET_MS = -3 * 60 * 60 * 1000;

export interface JanelaCobrancaPix {
  readonly txid: string;
  /** When the cob was created (payment creation). */
  readonly criadaEm: Date;
  /** When the cob stopped accepting payment. */
  readonly expiraEm: Date;
  /** Exact amount the cob charged. */
  readonly valorCents: number;
}

export interface CreditoPixExtrato {
  readonly txid: string;
  readonly e2eId: string;
  readonly valorCents: number;
  readonly creditadoEm: Date;
}

export type MotivoExtratoInconclusivo =
  | 'extrato_indisponivel'
  | 'linha_ilegivel'
  | 'credito_ambiguo'
  | 'valor_divergente'
  | 'fora_da_janela'
  | 'debito_relacionado';

export type VerificacaoCreditoPix =
  | { readonly tipo: 'creditado'; readonly credito: CreditoPixExtrato }
  | { readonly tipo: 'ausente' }
  | { readonly tipo: 'inconclusivo'; readonly motivo: MotivoExtratoInconclusivo };

export interface VerificarCreditosPixDeps {
  readonly pixExtratoReader: PixExtratoReader;
  readonly clock: () => Date;
  /** Injectable pacing (tests pass a no-op). */
  readonly esperar?: (ms: number) => Promise<void>;
  /**
   * Read each window's statement through TODAY, not just the day after
   * expiry. Historical recovery uses it so a reversal (MED/devolução) booked
   * days or weeks after the credit is seen before approving.
   */
  readonly ateHoje?: boolean;
}

export interface ResultadoVerificacaoCreditos {
  /** One entry per requested txid. */
  readonly porTxid: ReadonlyMap<string, VerificacaoCreditoPix>;
  readonly consultas: number;
  /** Error category of the range query that stopped the walk, if any. */
  readonly falha: string | null;
}

/**
 * Reads the statement for all windows and classifies each txid. Never
 * throws for provider failures: an unreadable range yields `inconclusivo`.
 */
export async function verificarCreditosPixNoExtrato(
  deps: VerificarCreditosPixDeps,
  janelas: readonly JanelaCobrancaPix[],
): Promise<ResultadoVerificacaoCreditos> {
  const porTxid = new Map<string, VerificacaoCreditoPix>();
  if (janelas.length === 0) return { porTxid, consultas: 0, falha: null };

  const hoje = diaBrt(deps.clock());
  const ateHoje = deps.ateHoje === true;
  const faixas = faixasDeConsulta(janelas, hoje, ateHoje);
  const esperar = deps.esperar ?? esperarPadrao;
  const movimentosPorFaixa: Array<{
    readonly faixa: FaixaDias;
    readonly movimentos: readonly MovimentoPixExtrato[];
  }> = [];
  let consultas = 0;
  let falha: string | null = null;

  for (const faixa of faixas) {
    if (consultas > 0) await esperar(INTERVALO_ENTRE_CONSULTAS_MS);
    consultas += 1;
    try {
      const movimentos = await deps.pixExtratoReader.listarMovimentosPix({
        dataInicio: faixa.inicio,
        dataFim: faixa.fim,
      });
      movimentosPorFaixa.push({ faixa, movimentos });
    } catch (error) {
      falha = error instanceof Error && 'motivo' in error ? String(error.motivo) : 'unknown';
      break;
    }
  }

  for (const janela of janelas) {
    const necessaria = faixaDaJanela(janela, hoje, ateHoje);
    const movimentos = movimentosCobrindo(necessaria, movimentosPorFaixa);
    porTxid.set(
      janela.txid,
      movimentos
        ? classificar(janela, movimentos)
        : { tipo: 'inconclusivo', motivo: 'extrato_indisponivel' },
    );
  }
  return { porTxid, consultas, falha };
}

/**
 * The movements of every successfully read range that together cover EVERY
 * day of `necessaria` (a long window spans several ≤31-day chunks), or null
 * when any day is uncovered (a chunk failed or was never read).
 */
function movimentosCobrindo(
  necessaria: FaixaDias,
  lidas: ReadonlyArray<{
    readonly faixa: FaixaDias;
    readonly movimentos: readonly MovimentoPixExtrato[];
  }>,
): MovimentoPixExtrato[] | null {
  const movimentos: MovimentoPixExtrato[] = [];
  let dia = necessaria.inicio;
  while (dia <= necessaria.fim) {
    const lida = lidas.find(({ faixa }) => faixa.inicio <= dia && dia <= faixa.fim);
    if (!lida) return null;
    movimentos.push(...lida.movimentos);
    dia = somarDias(lida.faixa.fim, 1);
  }
  return movimentos;
}

function classificar(
  janela: JanelaCobrancaPix,
  movimentos: readonly MovimentoPixExtrato[],
): VerificacaoCreditoPix {
  // A txId equal to ours only after trimming/case-folding is NOT our txid,
  // but it is not proof of absence either.
  const nossos = movimentos.filter(
    (m) => m.txid !== undefined && normalizarTxid(m.txid) === normalizarTxid(janela.txid),
  );
  if (nossos.some((m) => m.txid !== janela.txid)) {
    return { tipo: 'inconclusivo', motivo: 'linha_ilegivel' };
  }
  if (nossos.some((m) => m.tipoOperacao === 'D')) {
    return { tipo: 'inconclusivo', motivo: 'debito_relacionado' };
  }
  if (nossos.some((m) => m.tipoOperacao !== 'C' || m.tipoTransacao !== 'PIX')) {
    return { tipo: 'inconclusivo', motivo: 'linha_ilegivel' };
  }
  if (nossos.length === 0) {
    return movimentos.some((m) => podeSerNossoCredito(m, janela))
      ? { tipo: 'inconclusivo', motivo: 'linha_ilegivel' }
      : { tipo: 'ausente' };
  }
  return classificarCreditos(janela, nossos, movimentos);
}

function classificarCreditos(
  janela: JanelaCobrancaPix,
  creditos: readonly MovimentoPixExtrato[],
  movimentos: readonly MovimentoPixExtrato[],
): VerificacaoCreditoPix {
  // The same statement line may be repeated (pagination overlap, replays):
  // identical lines collapse; anything that is not identical is ambiguous.
  const distintos = new Map<string, CreditoPixExtrato>();
  for (const credito of creditos) {
    if (
      credito.e2eId === undefined ||
      !PixCobrancaE2eIdSchema.safeParse(credito.e2eId).success ||
      credito.valorCents === undefined ||
      credito.ocorridoEm === undefined ||
      credito.somenteData === true
    ) {
      return { tipo: 'inconclusivo', motivo: 'linha_ilegivel' };
    }
    distintos.set(`${credito.e2eId}|${credito.valorCents}|${credito.ocorridoEm.getTime()}`, {
      txid: janela.txid,
      e2eId: credito.e2eId,
      valorCents: credito.valorCents,
      creditadoEm: credito.ocorridoEm,
    });
  }
  const [credito, ...outros] = [...distintos.values()];
  if (credito === undefined || outros.length > 0) {
    return { tipo: 'inconclusivo', motivo: 'credito_ambiguo' };
  }
  if (credito.valorCents !== janela.valorCents) {
    return { tipo: 'inconclusivo', motivo: 'valor_divergente' };
  }
  if (!dentroDaJanela(janela, credito.creditadoEm)) {
    return { tipo: 'inconclusivo', motivo: 'fora_da_janela' };
  }
  // Any non-credit row on the same E2E (MED/devolução/estorno, or a row whose
  // operation Inter did not state) means the money may not be with us any
  // more: never auto-approve on top of it. TARIFA rows never reach here.
  if (movimentos.some((m) => m.tipoOperacao !== 'C' && m.e2eId === credito.e2eId)) {
    return { tipo: 'inconclusivo', motivo: 'debito_relacionado' };
  }
  return { tipo: 'creditado', credito };
}

function normalizarTxid(txid: string): string {
  return txid.trim().toLowerCase();
}

/**
 * A row without a txId that could still be this cob's credit: not a known
 * debit, amount equal or unreadable, time inside the window or unreadable.
 * Never proof of absence — the cob stays pending (bounded retry).
 */
function podeSerNossoCredito(m: MovimentoPixExtrato, janela: JanelaCobrancaPix): boolean {
  if (m.txid !== undefined || m.tipoOperacao === 'D') return false;
  if (m.valorCents !== undefined && m.valorCents !== janela.valorCents) return false;
  return m.ocorridoEm === undefined || dentroDaJanela(janela, m.ocorridoEm, m.somenteData === true);
}

function dentroDaJanela(janela: JanelaCobrancaPix, instante: Date, somenteData = false): boolean {
  const inicio = janela.criadaEm.getTime() - MARGEM_JANELA_EXTRATO_MS;
  const fim = janela.expiraEm.getTime() + MARGEM_JANELA_EXTRATO_MS;
  if (!somenteData) return instante.getTime() >= inicio && instante.getTime() <= fim;
  // Day granularity only: the BRT day must intersect the window.
  const dia = diaBrt(instante);
  return diaBrt(new Date(inicio)) <= dia && dia <= diaBrt(new Date(fim));
}

interface FaixaDias {
  readonly inicio: string;
  readonly fim: string;
}

/**
 * Days a window needs: from the BRT day of (creation − margin) to the BRT day
 * AFTER (expiry + margin) — a late booking can land on the next statement
 * day — capped at today.
 */
function faixaDaJanela(janela: JanelaCobrancaPix, hoje: string, ateHoje = false): FaixaDias {
  const inicio = diaBrt(new Date(janela.criadaEm.getTime() - MARGEM_JANELA_EXTRATO_MS));
  const fimBruto = ateHoje
    ? hoje
    : diaBrt(new Date(janela.expiraEm.getTime() + MARGEM_JANELA_EXTRATO_MS + DIA_MS));
  const fim = fimBruto > hoje ? hoje : fimBruto;
  return { inicio, fim: fim < inicio ? inicio : fim };
}

/**
 * Merges every window into as few ≤ {@link MAX_DIAS_POR_CONSULTA}-day ranges
 * as possible. Windows are sorted by start; a window joins the current range
 * while the range stays within the cap, otherwise it opens a new range.
 */
export function faixasDeConsulta(
  janelas: readonly JanelaCobrancaPix[],
  hoje: string,
  ateHoje = false,
): FaixaDias[] {
  const necessarias = janelas
    .map((janela) => faixaDaJanela(janela, hoje, ateHoje))
    .sort((a, b) => (a.inicio < b.inicio ? -1 : a.inicio > b.inicio ? 1 : 0));
  const faixas: FaixaDias[] = [];
  for (const faixa of necessarias) {
    const atual = faixas.at(-1);
    if (atual && faixa.fim <= atual.fim) continue;
    if (atual && diasEntre(atual.inicio, faixa.fim) < MAX_DIAS_POR_CONSULTA) {
      faixas[faixas.length - 1] = { inicio: atual.inicio, fim: faixa.fim };
      continue;
    }
    faixas.push(faixa);
  }
  return faixas.flatMap(dividirEmBlocos);
}

/** Splits a range into consecutive chunks of at most MAX_DIAS_POR_CONSULTA days. */
function dividirEmBlocos(faixa: FaixaDias): FaixaDias[] {
  const blocos: FaixaDias[] = [];
  let inicio = faixa.inicio;
  while (inicio <= faixa.fim) {
    const fimBloco = somarDias(inicio, MAX_DIAS_POR_CONSULTA - 1);
    const fim = fimBloco < faixa.fim ? fimBloco : faixa.fim;
    blocos.push({ inicio, fim });
    inicio = somarDias(fim, 1);
  }
  return blocos;
}

function somarDias(dia: string, dias: number): string {
  return new Date(Date.parse(`${dia}T00:00:00Z`) + dias * DIA_MS).toISOString().slice(0, 10);
}

function diasEntre(inicio: string, fim: string): number {
  return Math.round((Date.parse(`${fim}T00:00:00Z`) - Date.parse(`${inicio}T00:00:00Z`)) / DIA_MS);
}

export function diaBrt(instante: Date): string {
  return new Date(instante.getTime() + BRT_OFFSET_MS).toISOString().slice(0, 10);
}

function esperarPadrao(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
