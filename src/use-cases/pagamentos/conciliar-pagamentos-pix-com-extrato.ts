import { SpanStatusCode } from '@opentelemetry/api';
import { z } from 'zod/v4';
import type { CampanhaRepository } from '../../adapters/arrecadacao/campanha-repository.js';
import type { ContribuicaoRepository } from '../../adapters/arrecadacao/contribuicao-repository.js';
import type { PagamentoEventPublisher } from '../../adapters/pagamentos/event-publisher.js';
import type { LivroFinanceiroRepository } from '../../adapters/pagamentos/financeiro/livro-repository.js';
import type { PixExtratoReader } from '../../adapters/pagamentos/pix-extrato-reader.js';
import type { PagamentoRepository } from '../../adapters/pagamentos/repository.js';
import {
  type Pagamento,
  podeRecuperarPagamentoRejeitadoPorExtrato,
  STATUS_BRUTO_CREDITO_EXTRATO,
  type StatusPagamento,
} from '../../domain/pagamentos/entities/pagamento.js';
import { IdPagamentoSchema } from '../../domain/pagamentos/value-objects/ids.js';
import { FinanceiroPagamentoJaRegistradoError } from '../../errors/pagamentos/financeiro/pagamento-ja-registrado.error.js';
import { PagamentosInputInvalidoError } from '../../errors/pagamentos/input-invalido.error.js';
import type { Observability } from '../../observability/observability.js';
import {
  type FinalizarPagamentoAprovadoDeps,
  finalizarPagamentoAprovadoComTransacaoVerificada,
} from '../checkout/finalizar-pagamento-aprovado.js';
import type { PixReceiptNotifier } from './aprovar-pagamento.js';
import {
  type CreditoPixExtrato,
  type JanelaCobrancaPix,
  type MotivoExtratoInconclusivo,
  type VerificacaoCreditoPix,
  verificarCreditosPixNoExtrato,
} from './verificar-creditos-pix-extrato.js';

/** One call never asks Inter about more payments than this. */
export const CONCILIACAO_EXTRATO_LOTE_MAX = 300;

export const ConciliarPagamentosPixComExtratoInputSchema = z.object({
  idsPagamento: z.array(IdPagamentoSchema).min(1).max(CONCILIACAO_EXTRATO_LOTE_MAX),
  ator: z.object({
    idUsuario: z.string().trim().min(1),
    email: z.string().trim().min(1),
  }),
});
export type ConciliarPagamentosPixComExtratoInput = z.infer<
  typeof ConciliarPagamentosPixComExtratoInputSchema
>;

export type ResultadoConciliacaoExtrato =
  | {
      readonly idPagamento: string;
      readonly resultado: 'aprovado';
      readonly e2eId: string;
      readonly creditadoEm: Date;
    }
  | { readonly idPagamento: string; readonly resultado: 'ja_aprovado' }
  | { readonly idPagamento: string; readonly resultado: 'sem_credito' }
  | {
      readonly idPagamento: string;
      readonly resultado: 'inconclusivo';
      readonly motivo: MotivoExtratoInconclusivo;
    }
  | {
      readonly idPagamento: string;
      readonly resultado: 'inelegivel';
      readonly status: StatusPagamento;
    }
  | { readonly idPagamento: string; readonly resultado: 'nao_encontrado' }
  | { readonly idPagamento: string; readonly resultado: 'falhou' };

export interface ConciliarPagamentosPixComExtratoDeps {
  readonly pagamentoRepository: PagamentoRepository;
  readonly pagamentoEventPublisher: PagamentoEventPublisher;
  readonly contribuicaoRepository: ContribuicaoRepository;
  readonly campanhaRepository: CampanhaRepository;
  readonly livroFinanceiroRepository: LivroFinanceiroRepository;
  readonly pixExtratoReader: PixExtratoReader;
  readonly clock: () => Date;
  readonly observability: Observability;
  readonly pixReceiptNotifier?: PixReceiptNotifier;
  readonly lifecyclePaymentFinalized?: FinalizarPagamentoAprovadoDeps['lifecyclePaymentFinalized'];
  readonly esperar?: (ms: number) => Promise<void>;
}

/**
 * aperture-s7njl — "Conciliar com extrato": recovers Inter PIX payments the
 * reconciler rejected because GET /cob still said ATIVA after expiry
 * (incident 07/12), for one payment (admin button) or a batch (audit of
 * past cases).
 *
 * Every safety rule is server-side; the caller supplies only payment ids and
 * the authenticated operator:
 *   - eligibility is the domain's {@link podeRecuperarPagamentoRejeitadoPorExtrato};
 *   - evidence is read HERE from the Inter statement (exact txid, exact
 *     amount, inside the cob window, unambiguous, no related debit) — never
 *     taken from the request;
 *   - the approval goes through the SAME verified approval/finalize path as a
 *     settled cob (event, ledger, receipt, lifecycle), with a `rejeitado`
 *     CAS and an audit row (who/when/E2E) written in the same transaction;
 *   - a repeated click finds the payment `aprovado` → `ja_aprovado`, no-op.
 * Statement reads are batched into as few paced range queries as possible.
 */
export async function conciliarPagamentosPixComExtrato(
  deps: ConciliarPagamentosPixComExtratoDeps,
  input: ConciliarPagamentosPixComExtratoInput,
): Promise<readonly ResultadoConciliacaoExtrato[]> {
  return deps.observability.tracer.startActiveSpan(
    'conciliarPagamentosPixComExtrato',
    async (span) => {
      try {
        const parsed = ConciliarPagamentosPixComExtratoInputSchema.safeParse(input);
        if (!parsed.success) {
          throw new PagamentosInputInvalidoError(
            parsed.error.issues.map((issue) => issue.message).join('; '),
          );
        }
        const ids = [...new Set(parsed.data.idsPagamento)];
        span.setAttribute('conciliacao.pagamentos', ids.length);

        const resultados = new Map<string, ResultadoConciliacaoExtrato>();
        const elegiveis: JanelaCobrancaPix[] = [];
        const idPorTxid = new Map<string, string>();
        for (const idPagamento of ids) {
          const pagamento = await deps.pagamentoRepository.findById(idPagamento);
          if (pagamento?.status === 'aprovado') {
            resultados.set(idPagamento, await reaplicarAprovado(deps, pagamento));
            continue;
          }
          const triagem = triar(idPagamento, pagamento);
          if ('resultado' in triagem) {
            resultados.set(idPagamento, triagem);
          } else {
            elegiveis.push(triagem);
            idPorTxid.set(triagem.txid, idPagamento);
          }
        }

        const verificacao = await verificarCreditosPixNoExtrato(
          {
            pixExtratoReader: deps.pixExtratoReader,
            clock: deps.clock,
            ...(deps.esperar ? { esperar: deps.esperar } : {}),
            // Past cases: also see any reversal booked after the credit.
            ateHoje: true,
          },
          elegiveis,
        );
        span.setAttribute('conciliacao.consultas_extrato', verificacao.consultas);
        if (verificacao.falha !== null) {
          deps.observability.logger.warn('pagamento.conciliacao_extrato.extrato_indisponivel', {
            reason: verificacao.falha,
            pagamentos: elegiveis.length,
          });
        }

        for (const janela of elegiveis) {
          const idPagamento = idPorTxid.get(janela.txid) ?? '';
          resultados.set(
            idPagamento,
            await decidir(
              deps,
              idPagamento,
              janela,
              verificacao.porTxid.get(janela.txid),
              parsed.data.ator,
            ),
          );
        }

        span.setStatus({ code: SpanStatusCode.OK });
        return ids.map(
          (idPagamento) =>
            resultados.get(idPagamento) ?? { idPagamento, resultado: 'falhou' as const },
        );
      } catch (error) {
        span.recordException(error as Error);
        span.setStatus({ code: SpanStatusCode.ERROR, message: (error as Error).message });
        throw error;
      } finally {
        span.end();
      }
    },
  );
}

async function decidir(
  deps: ConciliarPagamentosPixComExtratoDeps,
  idPagamento: string,
  janela: JanelaCobrancaPix,
  achado: VerificacaoCreditoPix | undefined,
  ator: ConciliarPagamentosPixComExtratoInput['ator'],
): Promise<ResultadoConciliacaoExtrato> {
  if (achado?.tipo === 'creditado') {
    return aprovarPorExtrato(deps, idPagamento, janela, achado.credito, ator);
  }
  if (achado?.tipo === 'ausente') return { idPagamento, resultado: 'sem_credito' };
  return {
    idPagamento,
    resultado: 'inconclusivo',
    motivo: achado?.motivo ?? 'extrato_indisponivel',
  };
}

/**
 * Already approved (a repeated click, or a previous click whose bookkeeping
 * failed AFTER the approval CAS committed). Inter PIX payments replay the
 * finalizer from the PERSISTED verified transaction: it never re-approves,
 * re-publishes or re-sends the receipt (those belong to the CAS winner), but
 * it does repair a missing ledger and re-admits the lifecycle email.
 */
async function reaplicarAprovado(
  deps: ConciliarPagamentosPixComExtratoDeps,
  pagamento: Pagamento,
): Promise<ResultadoConciliacaoExtrato> {
  const idPagamento = pagamento.id;
  const transacao = pagamento.transacaoExterna;
  if (pagamento.intencao.metodo !== 'pix' || transacao?.provedor !== 'inter') {
    return { idPagamento, resultado: 'ja_aprovado' };
  }
  try {
    await finalizarComReplay(() =>
      finalizarPagamentoAprovadoComTransacaoVerificada(finalizarDeps(deps), {
        idPagamento,
        transacao,
      }),
    );
    return { idPagamento, resultado: 'ja_aprovado' };
  } catch (error) {
    deps.observability.logger.error('pagamento.conciliacao_extrato.falhou', {
      idPagamento,
      errorType: error instanceof Error ? error.name : 'unknown',
    });
    return { idPagamento, resultado: 'falhou' };
  }
}

function finalizarDeps(deps: ConciliarPagamentosPixComExtratoDeps) {
  return {
    pagamentoRepository: deps.pagamentoRepository,
    pagamentoEventPublisher: deps.pagamentoEventPublisher,
    contribuicaoRepository: deps.contribuicaoRepository,
    campanhaRepository: deps.campanhaRepository,
    livroFinanceiroRepository: deps.livroFinanceiroRepository,
    clock: deps.clock,
    observability: deps.observability,
    ...(deps.pixReceiptNotifier ? { pixReceiptNotifier: deps.pixReceiptNotifier } : {}),
    lifecyclePaymentFinalized: deps.lifecyclePaymentFinalized,
  };
}

/**
 * Two concurrent clicks: the approval CAS has one winner, but both may race
 * to write the ledger. The loser replays once — the replay path verifies the
 * winner's ledger instead of writing its own.
 */
async function finalizarComReplay(finalizar: () => Promise<unknown>): Promise<void> {
  try {
    await finalizar();
  } catch (error) {
    if (!(error instanceof FinanceiroPagamentoJaRegistradoError)) throw error;
    await finalizar();
  }
}

/** Eligibility, decided from OUR persisted state only (never request input). */
function triar(
  idPagamento: string,
  pagamento: Pagamento | undefined,
): ResultadoConciliacaoExtrato | JanelaCobrancaPix {
  if (!pagamento) return { idPagamento, resultado: 'nao_encontrado' };
  const { externalRef, expiraEm } = pagamento.intencao;
  if (!podeRecuperarPagamentoRejeitadoPorExtrato(pagamento) || !externalRef || !expiraEm) {
    return { idPagamento, resultado: 'inelegivel', status: pagamento.status };
  }
  return {
    txid: externalRef,
    criadaEm: pagamento.criadoEm,
    expiraEm,
    valorCents: pagamento.intencao.composicaoValoresAggregate.totalPaidCents,
  };
}

async function aprovarPorExtrato(
  deps: ConciliarPagamentosPixComExtratoDeps,
  idPagamento: string,
  janela: JanelaCobrancaPix,
  credito: CreditoPixExtrato,
  ator: ConciliarPagamentosPixComExtratoInput['ator'],
): Promise<ResultadoConciliacaoExtrato> {
  try {
    await finalizarComReplay(() =>
      finalizarPagamentoAprovadoComTransacaoVerificada(finalizarDeps(deps), {
        idPagamento,
        transacao: {
          id: credito.e2eId,
          provedor: 'inter',
          status: 'aprovado',
          amountCents: credito.valorCents,
          criadaEm: credito.creditadoEm,
          statusBruto: STATUS_BRUTO_CREDITO_EXTRATO,
        },
        conciliacaoExtrato: { txid: janela.txid, origem: 'admin', ator },
      }),
    );
    deps.observability.logger.info('pagamento.conciliado_por_extrato', {
      idPagamento,
      idAtor: ator.idUsuario,
    });
    return {
      idPagamento,
      resultado: 'aprovado',
      e2eId: credito.e2eId,
      creditadoEm: credito.creditadoEm,
    };
  } catch (error) {
    deps.observability.logger.error('pagamento.conciliacao_extrato.falhou', {
      idPagamento,
      errorType: error instanceof Error ? error.name : 'unknown',
    });
    return { idPagamento, resultado: 'falhou' };
  }
}
