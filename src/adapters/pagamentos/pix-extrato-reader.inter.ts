import { SpanStatusCode, trace } from '@opentelemetry/api';
import {
  InterHttpClient,
  type InterHttpConfig,
  type InterHttpTransport,
  parseJson,
} from './inter-http.js';
import {
  type ListarMovimentosPixInput,
  type MovimentoPixExtrato,
  PixExtratoIndisponivelError,
  type PixExtratoReader,
} from './pix-extrato-reader.js';

const tracer = trace.getTracer('frame');

const PAGE_SIZE = 1000;
/**
 * Inter 429s `extrato/completo` after ~10 calls even at 2s spacing; ~8s per
 * page is the cadence that held in the 07/12 audit.
 */
export const INTERVALO_ENTRE_PAGINAS_EXTRATO_MS = 8_000;
/** Hard cap so a misbehaving paginator can never loop forever. */
const MAX_PAGES = 50;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const E2E = /^[A-Za-z0-9]{32}$/;
/** Inter decimal string; extra fractional digits only when zero (never round money). */
const VALOR = /^(\d{1,10})(?:\.(\d{1,2})0*)?$/;
/** `yyyy-mm-dd HH:mm[:ss[.fff]]` or the same with `T`, no offset → Brasília time. */
const LOCAL_DATETIME = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?)$/;
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * aperture-s7njl — Inter statement reader for PIX movements. Uses the
 * banking credential set (`INTER_*`, the same account and `extrato.read`
 * scope as {@link InterProcessingFeeReader}); never the cobrança credentials.
 *
 * Every page must be read: any non-200, unparseable body, empty page before
 * the declared last page, or page cap overflow throws
 * {@link PixExtratoIndisponivelError}. Adapters emit spans only; no logging,
 * and no statement content (payer names/documents) ever reaches a span.
 */
export class PixExtratoReaderInter implements PixExtratoReader {
  private readonly http: InterHttpClient;
  private readonly esperar: (ms: number) => Promise<void>;

  constructor(
    config: InterHttpConfig,
    transport?: InterHttpTransport,
    /** Injectable page pacing (tests pass a no-op). */
    esperar: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    this.esperar = esperar;
    this.http = new InterHttpClient({ ...config, scope: 'extrato.read' }, transport);
  }

  async listarMovimentosPix(
    input: ListarMovimentosPixInput,
  ): Promise<readonly MovimentoPixExtrato[]> {
    return tracer.startActiveSpan('inter.extrato.listarMovimentosPix', async (span) => {
      span.setAttributes({
        'extrato.data_inicio': input.dataInicio,
        'extrato.data_fim': input.dataFim,
      });
      // Only `tipoTransacao === 'PIX'` rows are mapped: TARIFA debits carry
      // the same E2E as the PIX they charge for and are NOT refunds.
      try {
        if (!DAY.test(input.dataInicio) || !DAY.test(input.dataFim)) {
          throw new PixExtratoIndisponivelError('invalid_input');
        }
        const movimentos = await this.lerTodasAsPaginas(input, span);
        span.setAttribute('extrato.movimentos_pix', movimentos.length);
        span.setStatus({ code: SpanStatusCode.OK });
        return movimentos;
      } catch (error) {
        const wrapped =
          error instanceof PixExtratoIndisponivelError
            ? error
            : new PixExtratoIndisponivelError('unavailable');
        span.setAttribute('extrato.erro', wrapped.motivo);
        span.recordException(wrapped);
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw wrapped;
      } finally {
        span.end();
      }
    });
  }

  private async lerTodasAsPaginas(
    input: ListarMovimentosPixInput,
    span: { setAttribute(key: string, value: number): unknown },
  ): Promise<MovimentoPixExtrato[]> {
    const token = await this.http.getToken();
    const movimentos: MovimentoPixExtrato[] = [];
    for (let pagina = 0; pagina < MAX_PAGES; pagina += 1) {
      if (pagina > 0) await this.esperar(INTERVALO_ENTRE_PAGINAS_EXTRATO_MS);
      const query = new URLSearchParams({
        dataInicio: input.dataInicio,
        dataFim: input.dataFim,
        pagina: String(pagina),
        tamanhoPagina: String(PAGE_SIZE),
      });
      const response = await this.http.request(
        'GET',
        `/banking/v2/extrato/completo?${query}`,
        this.http.jsonHeaders(token),
      );
      checkStatus(response.statusCode);
      const body = parsePagina(response.body);
      for (const raw of body.transacoes) {
        const movimento = mapMovimentoPix(raw);
        if (movimento) movimentos.push(movimento);
      }
      span.setAttribute('extrato.paginas', pagina + 1);
      if (isUltimaPagina(body, pagina)) return movimentos;
      // An empty page that does not declare itself last is not proof of
      // completion (same rule as the fee reader).
      if (body.transacoes.length === 0) throw new PixExtratoIndisponivelError('incomplete');
    }
    throw new PixExtratoIndisponivelError('incomplete');
  }
}

function checkStatus(status: number): void {
  if (status === 429) throw new PixExtratoIndisponivelError('rate_limited');
  if (status === 401 || status === 403) throw new PixExtratoIndisponivelError('auth');
  if (status !== 200) throw new PixExtratoIndisponivelError('unavailable');
}

/**
 * Maps every row that IS or MIGHT BE a PIX movement. Rows Inter explicitly
 * types as something else (TARIFA, BOLETO, ...) without a txId are skipped:
 * a TARIFA debit carries the E2E of the PIX it charges for and is not a
 * refund. Anything unidentifiable is reported with `desconhecido` fields so
 * the use case treats it conservatively instead of as proof of absence.
 */
function mapMovimentoPix(raw: unknown): MovimentoPixExtrato | null {
  if (raw === null || typeof raw !== 'object') {
    return { tipoTransacao: 'desconhecido', tipoOperacao: 'desconhecido' };
  }
  const row = raw as {
    tipoTransacao?: unknown;
    tipoOperacao?: unknown;
    valor?: unknown;
    dataInclusao?: unknown;
    dataTransacao?: unknown;
    detalhes?: unknown;
  };
  const { txid, e2eId } = lerDetalhes(row.detalhes);
  const tipoTransacao = classificarTipoTransacao(row.tipoTransacao);
  if (tipoTransacao === null && txid === undefined) return null;
  const valorCents = parseValorCents(row.valor);
  const instante = parseInstante(row.dataInclusao, row.dataTransacao);
  return {
    tipoTransacao: tipoTransacao ?? 'desconhecido',
    tipoOperacao:
      row.tipoOperacao === 'C' || row.tipoOperacao === 'D' ? row.tipoOperacao : 'desconhecido',
    ...(txid !== undefined ? { txid } : {}),
    ...(e2eId !== undefined ? { e2eId } : {}),
    ...(valorCents !== undefined ? { valorCents } : {}),
    ...(instante !== undefined ? instante : {}),
  };
}

function lerDetalhes(detalhes: unknown): { txid?: string; e2eId?: string } {
  if (detalhes === null || typeof detalhes !== 'object') return {};
  const { txId, endToEndId } = detalhes as { txId?: unknown; endToEndId?: unknown };
  return {
    // Exact, untrimmed: a padded/altered txId must never equal ours by accident.
    ...(typeof txId === 'string' && txId !== '' ? { txid: txId } : {}),
    ...(typeof endToEndId === 'string' && E2E.test(endToEndId) ? { e2eId: endToEndId } : {}),
  };
}

/** `PIX`; `desconhecido` when absent/blank; null when explicitly another type. */
function classificarTipoTransacao(tipo: unknown): 'PIX' | 'desconhecido' | null {
  if (tipo === 'PIX') return 'PIX';
  return typeof tipo === 'string' && tipo.trim() !== '' ? null : 'desconhecido';
}

/**
 * Exact cents only. A JSON number is read through its shortest decimal
 * representation (never `toFixed`, which would round 84.004 to 84.00).
 */
function parseValorCents(valor: unknown): number | undefined {
  const text = typeof valor === 'number' && Number.isFinite(valor) ? String(valor) : valor;
  if (typeof text !== 'string') return undefined;
  const match = VALOR.exec(text);
  if (!match) return undefined;
  const cents = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  return Number.isSafeInteger(cents) && cents > 0 ? cents : undefined;
}

function parseInstante(
  dataInclusao: unknown,
  dataTransacao: unknown,
): { ocorridoEm: Date; somenteData?: true } | undefined {
  const instante = parseDataHora(dataInclusao);
  if (instante) return { ocorridoEm: instante };
  const dia = parseDia(dataTransacao) ?? parseDia(dataInclusao);
  return dia ? { ocorridoEm: dia, somenteData: true } : undefined;
}

/** `yyyy-mm-dd HH:mm:ss[.fff]` (Brasília, as Inter sends it) or ISO with offset. */
function parseDataHora(value: unknown): Date | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  const local = LOCAL_DATETIME.exec(text);
  const iso = local ? `${local[1]}T${local[2]}-03:00` : ISO_WITH_OFFSET.test(text) ? text : null;
  if (iso === null) return undefined;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function parseDia(value: unknown): Date | undefined {
  if (typeof value !== 'string' || !DAY.test(value.trim())) return undefined;
  const parsed = new Date(`${value.trim()}T00:00:00-03:00`);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

interface PaginaExtrato {
  readonly transacoes: readonly unknown[];
  readonly ultimaPagina?: unknown;
  readonly totalPaginas?: unknown;
}

function parsePagina(body: string): PaginaExtrato {
  const parsed = parseJson<Partial<PaginaExtrato>>(body);
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.transacoes)) {
    throw new PixExtratoIndisponivelError('incomplete');
  }
  return parsed as PaginaExtrato;
}

function isUltimaPagina(body: PaginaExtrato, pagina: number): boolean {
  return (
    body.ultimaPagina === true ||
    (typeof body.totalPaginas === 'number' && pagina + 1 >= body.totalPaginas)
  );
}
