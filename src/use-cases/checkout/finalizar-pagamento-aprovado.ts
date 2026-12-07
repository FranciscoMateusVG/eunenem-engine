import { SpanStatusCode } from '@opentelemetry/api';
import { z } from 'zod/v4';
import type { CampanhaRepository } from '../../adapters/arrecadacao/campanha-repository.js';
import type { ContribuicaoRepository } from '../../adapters/arrecadacao/contribuicao-repository.js';
import type { PagamentoEventPublisher } from '../../adapters/pagamentos/event-publisher.js';
import type { LivroFinanceiroRepository } from '../../adapters/pagamentos/financeiro/livro-repository.js';
import type { PagamentoProvider } from '../../adapters/pagamentos/provider.js';
import type { PagamentoRepository } from '../../adapters/pagamentos/repository.js';
import {
  type Pagamento,
  type TransacaoExterna,
  TransacaoExternaSchema,
} from '../../domain/pagamentos/entities/pagamento.js';
import type { LancamentoFinanceiro } from '../../domain/pagamentos/financeiro/entities/lancamento-financeiro.js';
import { DadosContribuinteSchema } from '../../domain/pagamentos/value-objects/dados-contribuinte.js';
import { IdPagamentoSchema } from '../../domain/pagamentos/value-objects/ids.js';
import { ArrecadacaoCampanhaNaoEncontradaError } from '../../errors/arrecadacao/campanha-nao-encontrada.error.js';
import { ArrecadacaoContribuicaoNaoEncontradaError } from '../../errors/arrecadacao/contribuicao-nao-encontrada.error.js';
import { PagamentosInputInvalidoError } from '../../errors/pagamentos/input-invalido.error.js';
import { PagamentoTransicaoStatusInvalidaError } from '../../errors/pagamentos/transicao-status-invalida.error.js';
import type { Observability } from '../../observability/observability.js';
import {
  aprovarPagamento,
  aprovarPagamentoComTransacaoVerificada,
  type ConciliacaoExtratoAprovacao,
  type PixReceiptNotifier,
} from '../pagamentos/aprovar-pagamento.js';
import { registrarEfeitosFinanceirosPagamentoAprovado } from '../pagamentos/financeiro/registrar-efeitos-financeiros-pagamento-aprovado.js';

export const FinalizarPagamentoAprovadoInputSchema = z.object({
  idPagamento: IdPagamentoSchema,
  /**
   * Plan 0015 (aperture-ucgok). Contribuinte snapshot delivered by the
   * payment provider in the webhook event. For Stripe this comes from
   * `checkout.session.completed`'s `custom_fields` (nome + mensagem)
   * + `customer_details` (email). The use-case writes it to
   * `IntencaoPagamento.contribuinte` through an atomic first-write-wins
   * projection before approval — the per-pagamento snapshot model under plan 0015 (each gift
   * attempt carries its own contribuinte; the contribuição aggregate
   * holds none).
   *
   * Optional: retry paths can fire this use-case without the
   * contribuinte (e.g. replay after the contribuinte was already
   * written on a prior attempt); the existing
   * `IntencaoPagamento.contribuinte` is preserved in that case.
   */
  contribuinte: DadosContribuinteSchema.optional(),
});

export type FinalizarPagamentoAprovadoInput = z.infer<typeof FinalizarPagamentoAprovadoInputSchema>;

export interface FinalizarPagamentoAprovadoResult {
  readonly pagamento: Pagamento;
  readonly lancamentos: readonly LancamentoFinanceiro[];
}

export interface FinalizarPagamentoAprovadoDeps {
  readonly pagamentoRepository: PagamentoRepository;
  readonly pagamentoProvider: PagamentoProvider;
  readonly pagamentoEventPublisher: PagamentoEventPublisher;
  readonly contribuicaoRepository: ContribuicaoRepository;
  readonly campanhaRepository: CampanhaRepository;
  readonly livroFinanceiroRepository: LivroFinanceiroRepository;
  readonly clock: () => Date;
  readonly observability: Observability;
  readonly pixReceiptNotifier?: PixReceiptNotifier;
  readonly lifecyclePaymentFinalized?: ((pagamento: Pagamento) => Promise<void>) | undefined;
}

export type FinalizarPagamentoAprovadoComTransacaoVerificadaDeps = Omit<
  FinalizarPagamentoAprovadoDeps,
  'pagamentoProvider'
>;

export interface FinalizarPagamentoAprovadoComTransacaoVerificadaInput
  extends FinalizarPagamentoAprovadoInput {
  readonly transacao: TransacaoExterna;
  /** aperture-s7njl — statement-proven settlement; see aprovarPagamentoComTransacaoVerificada. */
  readonly conciliacaoExtrato?: ConciliacaoExtratoAprovacao;
}

/**
 * Process Manager: depois que o provedor responde, este orquestrador *avança*
 * o workflow — aprova o Pagamento, persiste o contribuinte na intencao,
 * e dispara os efeitos financeiros (saldo + receita + passthrough).
 *
 * **Plan 0015 (aperture-ucgok).** Two structural changes from pre-collapse:
 *
 * 1. **Contribuinte writes happen here, on the pagamento.** The old
 *    saga had a separate `associarContribuinteContribuicao` step that
 *    flipped the contribuição's status field. With status gone,
 *    contribuinte lives on `IntencaoPagamento` and gets stamped at
 *    finalize time without rewriting lifecycle/provider state.
 *
 * 2. **5-state FSM (`pendente | processing | aprovado | rejeitado |
 *    estornado`).** Both `pendente` and `processing` are valid source
 *    states for the aprovado transition — card flows skip processing
 *    (charge.succeeded fires from pendente directly); pix flows transit
 *    through processing (payment_intent.processing → charge.succeeded).
 *    Idempotent on aprovado (replay path).
 *
 * **Idempotency contract:**
 *   1. Pagamento already `aprovado` → skip provider call, reuse state.
 *      The contribuinte is preserved (no overwrite on retry; the
 *      Stripe-provided value won the first time it ran).
 *   2. Lancamentos already exist → skip register, return existing.
 *   3. Pagamento in `rejeitado` or `estornado` → throw transition error.
 */
export async function finalizarPagamentoAprovado(
  deps: FinalizarPagamentoAprovadoDeps,
  input: FinalizarPagamentoAprovadoInput,
): Promise<FinalizarPagamentoAprovadoResult> {
  return finalizarPagamentoAprovadoInterno(deps, input, async (idPagamento) =>
    aprovarPagamento(
      {
        pagamentoRepository: deps.pagamentoRepository,
        pagamentoProvider: deps.pagamentoProvider,
        pagamentoEventPublisher: deps.pagamentoEventPublisher,
        clock: deps.clock,
        observability: deps.observability,
        ...(deps.pixReceiptNotifier ? { pixReceiptNotifier: deps.pixReceiptNotifier } : {}),
      },
      { idPagamento },
    ),
  );
}

/**
 * Finalize bookkeeping from an already-authoritatively-verified transaction.
 *
 * Banco Inter webhooks are unsigned hints; the caller first re-queries
 * GET /cob/{txid}. Once that read confirms the exact e2eId and amount, this
 * entry point applies the verified transaction without re-contacting the
 * generic PagamentoProvider (which can still be Stripe during coexistence).
 */
export async function finalizarPagamentoAprovadoComTransacaoVerificada(
  deps: FinalizarPagamentoAprovadoComTransacaoVerificadaDeps,
  input: FinalizarPagamentoAprovadoComTransacaoVerificadaInput,
): Promise<FinalizarPagamentoAprovadoResult> {
  const transacao = TransacaoExternaSchema.parse(input.transacao);
  return finalizarPagamentoAprovadoInterno(
    deps,
    input,
    async (idPagamento) =>
      aprovarPagamentoComTransacaoVerificada(
        {
          pagamentoRepository: deps.pagamentoRepository,
          pagamentoEventPublisher: deps.pagamentoEventPublisher,
          clock: deps.clock,
          observability: deps.observability,
          ...(deps.pixReceiptNotifier ? { pixReceiptNotifier: deps.pixReceiptNotifier } : {}),
        },
        {
          idPagamento,
          transacao,
          ...(input.conciliacaoExtrato ? { conciliacaoExtrato: input.conciliacaoExtrato } : {}),
        },
      ),
    (pagamento) => {
      const existente = pagamento.transacaoExterna;
      if (
        !existente ||
        existente.id !== transacao.id ||
        existente.provedor !== transacao.provedor ||
        existente.status !== transacao.status ||
        existente.amountCents !== transacao.amountCents
      ) {
        throw new PagamentosInputInvalidoError(
          'transacao verificada diverge do pagamento ja aprovado',
        );
      }
    },
    // aperture-s7njl — only the admin statement recovery may start from
    // `rejeitado`; the approval CAS re-checks recoverability in the domain.
    input.conciliacaoExtrato?.origem === 'admin',
  );
}

async function finalizarPagamentoAprovadoInterno(
  deps: FinalizarPagamentoAprovadoComTransacaoVerificadaDeps,
  input: FinalizarPagamentoAprovadoInput,
  aprovar: (idPagamento: string) => Promise<Pagamento>,
  validarRepeticao: (pagamento: Pagamento) => void = validarRepeticaoSemRestricoes,
  permitirOrigemRejeitado = false,
): Promise<FinalizarPagamentoAprovadoResult> {
  const {
    pagamentoRepository,
    contribuicaoRepository,
    campanhaRepository,
    livroFinanceiroRepository,
    clock,
    observability,
  } = deps;
  const { logger, tracer } = observability;

  return tracer.startActiveSpan('finalizarPagamentoAprovado', async (span) => {
    try {
      const parsed = FinalizarPagamentoAprovadoInputSchema.parse(input);
      span.setAttribute('checkout.pagamento.id', parsed.idPagamento);

      // step 0 (plan 0015): atomic first-write-wins contributor projection.
      // This deliberately updates no lifecycle/provider columns: a stale
      // webhook must never revert a concurrent approval CAS.
      const existingPagamento = await pagamentoRepository.findById(parsed.idPagamento);
      if (
        existingPagamento &&
        parsed.contribuinte &&
        existingPagamento.intencao.contribuinte === null
      ) {
        // Only write when (a) we have a contribuinte AND (b) the
        // pagamento doesn't already have one (preserves first-writer
        // wins on retry; matches the existing pi/ch external-ref shape).
        const stamped = await pagamentoRepository.setContribuinteIfAbsent(
          existingPagamento.id,
          parsed.contribuinte,
          clock(),
        );
        if (stamped) {
          logger.info('checkout.pagamento.contribuinte_stamped', {
            idPagamento: parsed.idPagamento,
          });
        }
      }

      // step 1: approve via Pagamentos — with idempotent replay
      // ----------------------------------------------------------
      // If already aprovado, skip the provider call. Both `pendente`
      // AND `processing` are valid source states for the aprovado
      // transition (plan 0015 5-state FSM); anything else throws.
      const refreshed = await pagamentoRepository.findById(parsed.idPagamento);
      let aprovado: Pagamento;
      if (refreshed?.status === 'aprovado') {
        validarRepeticao(refreshed);
        aprovado = refreshed;
        logger.info('checkout.pagamento.replay_aprovacao', { idPagamento: parsed.idPagamento });
      } else if (
        refreshed &&
        refreshed.status !== 'pendente' &&
        refreshed.status !== 'processing' &&
        !(permitirOrigemRejeitado && refreshed.status === 'rejeitado')
      ) {
        throw new PagamentoTransicaoStatusInvalidaError(refreshed.id, refreshed.status, 'aprovado');
      } else {
        aprovado = await aprovar(parsed.idPagamento);
      }

      // step 2: cross-BC context — Plan 0016 Phase 2 (aperture-eg1s2):
      // anchor contribuição is the FIRST contribuicao-tipo item; campanha
      // is hoisted onto `intencao.idCampanha` (cart-scope invariant).
      const anchorItem = aprovado.intencao.items.find((it) => it.tipo === 'contribuicao');
      if (!anchorItem || anchorItem.tipo !== 'contribuicao') {
        // Per locked decision #7, every cart has at least one contribuição
        // item — this branch is a defensive throw, not a normal path.
        throw new Error(`Pagamento ${aprovado.id} has no contribuicao item — invalid cart shape.`);
      }
      const idContribuicaoAnchor = anchorItem.idContribuicao;

      const contribuicao = await contribuicaoRepository.findById(idContribuicaoAnchor, {
        incluirArquivadas: true,
      });
      if (!contribuicao) {
        throw new ArrecadacaoContribuicaoNaoEncontradaError(idContribuicaoAnchor);
      }
      const campanha = await campanhaRepository.findById(aprovado.intencao.idCampanha);
      if (!campanha) {
        throw new ArrecadacaoCampanhaNaoEncontradaError(aprovado.intencao.idCampanha);
      }

      span.setAttribute('checkout.contribuicao.anchor.id', idContribuicaoAnchor);
      span.setAttribute('checkout.campanha.id', campanha.id);
      span.setAttribute('checkout.plataforma.id', campanha.idPlataforma);
      span.setAttribute('checkout.cart.itens_count', aprovado.intencao.items.length);

      // step 3: register Financeiro effects — with idempotent replay.
      // Build the per-item financeiro input from the cart.
      const existingLancamentos = await livroFinanceiroRepository.findLancamentosByIdPagamento(
        aprovado.id,
      );
      let lancamentos: readonly LancamentoFinanceiro[];
      if (existingLancamentos.length > 0) {
        lancamentos = existingLancamentos;
        logger.info('checkout.pagamento.replay_financeiro', {
          idPagamento: aprovado.id,
          lancamentosCount: lancamentos.length,
        });
      } else {
        lancamentos = await registrarEfeitosFinanceirosPagamentoAprovado(
          { livroFinanceiroRepository, clock, observability },
          {
            idPagamento: aprovado.id,
            idContribuicaoAnchor,
            idCampanha: campanha.id,
            statusPagamento: 'aprovado',
            items: aprovado.intencao.items.map((it) => ({
              idItemPagamento: it.id,
              composicaoValoresItem: it.composicaoValoresItem as never,
            })),
          },
        );
      }

      // A webhook is not complete merely because *some* ledger rows exist.
      // Verify the exact per-item financial projection before the archive may
      // record processed_at. This also closes the replay seam where an
      // approved payment with a partial/corrupt prior ledger used to be
      // treated as successfully converged.
      assertLancamentosConformamPagamento(aprovado, lancamentos);
      // Outbox admission cannot fail a completed financial operation. The scanner
      // recovers a crash/failure with owner-only recipients, never invented history.
      try {
        await deps.lifecyclePaymentFinalized?.(aprovado);
      } catch {
        logger.info('lifecycle_email.admission_failed', { idPagamento: aprovado.id });
      }

      logger.info('checkout.pagamento.finalizado', {
        idPlataforma: campanha.idPlataforma,
        idCampanha: campanha.id,
        idContribuicaoAnchor,
        idPagamento: aprovado.id,
        numeroDeItens: aprovado.intencao.items.length,
        totalPaidCents: aprovado.intencao.composicaoValoresAggregate.totalPaidCents,
        totalReceiverAmountCents: aprovado.intencao.composicaoValoresAggregate.totalReceiverCents,
        totalPlatformRevenueAmountCents: aprovado.intencao.composicaoValoresAggregate.totalFeeCents,
        totalSurchargeAmountCents: aprovado.intencao.composicaoValoresAggregate.totalSurchargeCents,
        lancamentosCount: lancamentos.length,
      });

      span.setStatus({ code: SpanStatusCode.OK });
      return { pagamento: aprovado, lancamentos };
    } catch (error) {
      span.recordException(error as Error);
      span.setStatus({ code: SpanStatusCode.ERROR, message: (error as Error).message });
      throw error;
    } finally {
      span.end();
    }
  });
}

function validarRepeticaoSemRestricoes(_pagamento: Pagamento): void {}

export function assertLancamentosConformamPagamento(
  pagamento: Pagamento,
  lancamentos: readonly LancamentoFinanceiro[],
): void {
  const expected = new Map<string, number>();
  for (const item of pagamento.intencao.items) {
    const composicao = item.composicaoValoresItem;
    if (composicao.tipo === 'contribuicao') {
      expected.set(`${item.id}:credito_saldo_recebedor`, composicao.lineReceiverAmountCents);
      expected.set(`${item.id}:credito_receita_plataforma`, composicao.lineFeeAmountCents);
    } else {
      expected.set(`${item.id}:credito_passthrough_surcharge`, composicao.amountCents);
    }
  }

  if (lancamentos.length !== expected.size) {
    throw new Error('pagamento aprovado possui livro financeiro incompleto');
  }
  const seen = new Set<string>();
  for (const lancamento of lancamentos) {
    const key = `${lancamento.idItemPagamento}:${lancamento.tipo}`;
    const amount = expected.get(key);
    if (
      seen.has(key) ||
      amount === undefined ||
      lancamento.idPagamento !== pagamento.id ||
      lancamento.amountCents !== amount
    ) {
      throw new Error('pagamento aprovado possui livro financeiro divergente');
    }
    seen.add(key);
  }
}
