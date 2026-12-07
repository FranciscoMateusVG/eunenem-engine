/**
 * aperture-s7njl — read port over the Banco Inter banking statement
 * (`GET /banking/v2/extrato/completo`, scope `extrato.read`).
 *
 * Incident 07/12: a cob was PAID (the statement carried the credit with our
 * exact txid) while `GET /pix/v2/cob/{txid}` kept answering ATIVA with
 * `pix: []`. The statement is therefore a second, independent authority the
 * reconciler consults before turning an expired ATIVA cob into `rejeitado`,
 * and the admin "Conciliar com extrato" recovery consults to undo such a
 * rejection.
 *
 * The adapter reports faithfully and decides nothing: it returns every PIX
 * (or possibly-PIX) movement — credit, debit or unidentifiable — in the
 * requested BRT date range, with each field present only when Inter sent a
 * well-formed value. Matching policy
 * (txid, window, amount, ambiguity, reversal) lives in the use case.
 */
export interface MovimentoPixExtrato {
  /**
   * `PIX`, or `desconhecido` when Inter sent no usable type (such rows might
   * be PIX). Rows explicitly typed as something else (TARIFA, ...) are only
   * returned when they carry a txId.
   */
  readonly tipoTransacao: 'PIX' | 'desconhecido';
  /** `desconhecido` when Inter's `tipoOperacao` is neither C nor D. */
  readonly tipoOperacao: 'C' | 'D' | 'desconhecido';
  /** `detalhes.txId`, verbatim (never trimmed or normalized). */
  readonly txid?: string;
  /** `detalhes.endToEndId`, only when it is a 32-char alphanumeric E2E. */
  readonly e2eId?: string;
  /** Integer cents; absent when Inter's `valor` is not an exact decimal. */
  readonly valorCents?: number;
  /** Instant of the movement; absent when no parseable timestamp/date. */
  readonly ocorridoEm?: Date;
  /** True when only a date (no time of day) was available for `ocorridoEm`. */
  readonly somenteData?: boolean;
}

export interface ListarMovimentosPixInput {
  /** Inclusive, `yyyy-mm-dd` (America/Sao_Paulo calendar day). */
  readonly dataInicio: string;
  /** Inclusive, `yyyy-mm-dd` (America/Sao_Paulo calendar day). */
  readonly dataFim: string;
}

export interface PixExtratoReader {
  /**
   * Returns EVERY PIX movement of the range or throws
   * {@link PixExtratoIndisponivelError}. A partial statement is never
   * returned: callers treat "not in the list" as proof of absence.
   */
  listarMovimentosPix(input: ListarMovimentosPixInput): Promise<readonly MovimentoPixExtrato[]>;
}

/**
 * The statement could not be read completely (HTTP error, rate limit,
 * timeout, malformed body, pagination that does not terminate). Never a
 * reason to reject a payment.
 */
export class PixExtratoIndisponivelError extends Error {
  readonly _tag = 'PixExtratoIndisponivelError';

  constructor(
    readonly motivo: 'rate_limited' | 'auth' | 'unavailable' | 'incomplete' | 'invalid_input',
  ) {
    super(`extrato_indisponivel:${motivo}`);
    this.name = 'PixExtratoIndisponivelError';
  }
}
