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
  const faixas = faixasDeConsulta(janelas, hoje);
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
    const necessaria = faixaDaJanela(janela, hoje);
    const cobertura = movimentosPorFaixa.find(
      ({ faixa }) => faixa.inicio <= necessaria.inicio && necessaria.fim <= faixa.fim,
    );
    porTxid.set(
      janela.txid,
      cobertura
        ? classificar(janela, cobertura.movimentos)
        : { tipo: 'inconclusivo', motivo: 'extrato_indisponivel' },
    );
  }
  return { porTxid, consultas, falha };
}

function classificar(
  janela: JanelaCobrancaPix,
  movimentos: readonly MovimentoPixExtrato[],
): VerificacaoCreditoPix {
  const creditos = movimentos.filter((m) => m.tipoOperacao === 'C' && m.txid === janela.txid);
  if (creditos.length === 0) return { tipo: 'ausente' };

  // The same statement line may be repeated (pagination overlap, replays):
  // identical lines collapse; anything that is not identical is ambiguous.
  const distintos = new Map<string, MovimentoPixExtrato>();
  for (const credito of creditos) {
    if (
      credito.e2eId === undefined ||
      !PixCobrancaE2eIdSchema.safeParse(credito.e2eId).success ||
      credito.valorCents === undefined ||
      credito.ocorridoEm === undefined
    ) {
      return { tipo: 'inconclusivo', motivo: 'linha_ilegivel' };
    }
    const chave = `${credito.e2eId}|${credito.valorCents}|${credito.ocorridoEm.getTime()}`;
    distintos.set(chave, credito);
  }
  if (distintos.size !== 1) return { tipo: 'inconclusivo', motivo: 'credito_ambiguo' };
  const [credito] = [...distintos.values()];
  if (
    credito === undefined ||
    credito.e2eId === undefined ||
    credito.valorCents === undefined ||
    credito.ocorridoEm === undefined
  ) {
    return { tipo: 'inconclusivo', motivo: 'linha_ilegivel' };
  }
  if (credito.valorCents !== janela.valorCents) {
    return { tipo: 'inconclusivo', motivo: 'valor_divergente' };
  }
  if (!dentroDaJanela(janela, credito.ocorridoEm, credito.somenteData === true)) {
    return { tipo: 'inconclusivo', motivo: 'fora_da_janela' };
  }
  // A debit that references the same E2E or txid (MED/devolução/estorno) means
  // the money may not be with us any more: never auto-approve on top of it.
  const e2eId = credito.e2eId;
  if (
    movimentos.some((m) => m.tipoOperacao === 'D' && (m.e2eId === e2eId || m.txid === janela.txid))
  ) {
    return { tipo: 'inconclusivo', motivo: 'debito_relacionado' };
  }
  return {
    tipo: 'creditado',
    credito: {
      txid: janela.txid,
      e2eId,
      valorCents: credito.valorCents,
      creditadoEm: credito.ocorridoEm,
    },
  };
}

function dentroDaJanela(janela: JanelaCobrancaPix, instante: Date, somenteData: boolean): boolean {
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
function faixaDaJanela(janela: JanelaCobrancaPix, hoje: string): FaixaDias {
  const inicio = diaBrt(new Date(janela.criadaEm.getTime() - MARGEM_JANELA_EXTRATO_MS));
  const fimBruto = diaBrt(new Date(janela.expiraEm.getTime() + MARGEM_JANELA_EXTRATO_MS + DIA_MS));
  const fim = fimBruto > hoje ? hoje : fimBruto;
  return { inicio, fim: fim < inicio ? inicio : fim };
}

/**
 * Merges every window into as few ≤ {@link MAX_DIAS_POR_CONSULTA}-day ranges
 * as possible. Windows are sorted by start; a window joins the current range
 * while the range stays within the cap, otherwise it opens a new range.
 */
export function faixasDeConsulta(janelas: readonly JanelaCobrancaPix[], hoje: string): FaixaDias[] {
  const necessarias = janelas
    .map((janela) => faixaDaJanela(janela, hoje))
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
  return faixas;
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
