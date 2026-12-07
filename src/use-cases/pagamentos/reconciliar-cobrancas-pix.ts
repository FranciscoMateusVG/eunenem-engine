import type { CampanhaRepository } from '../../adapters/arrecadacao/campanha-repository.js';
import type { ContribuicaoRepository } from '../../adapters/arrecadacao/contribuicao-repository.js';
import type { PagamentoEventPublisher } from '../../adapters/pagamentos/event-publisher.js';
import type { LivroFinanceiroRepository } from '../../adapters/pagamentos/financeiro/livro-repository.js';
import type {
  ConsultarCobrancaResult,
  PixCobrancaProvider,
} from '../../adapters/pagamentos/pix-cobranca-provider.js';
import type { PixExtratoReader } from '../../adapters/pagamentos/pix-extrato-reader.js';
import type {
  PagamentoRepository,
  PixCobrancaReconciliationCandidate,
} from '../../adapters/pagamentos/repository.js';
import {
  type Pagamento,
  STATUS_BRUTO_CREDITO_EXTRATO,
  type TransacaoExterna,
} from '../../domain/pagamentos/entities/pagamento.js';
import type { Observability } from '../../observability/observability.js';
import { finalizarPagamentoAprovadoComTransacaoVerificada } from '../checkout/finalizar-pagamento-aprovado.js';
import type { ConciliacaoExtratoAprovacao, PixReceiptNotifier } from './aprovar-pagamento.js';
import { rejeitarPagamentoComTransacaoVerificada } from './rejeitar-pagamento.js';
import {
  type JanelaCobrancaPix,
  type VerificacaoCreditoPix,
  verificarCreditosPixNoExtrato,
} from './verificar-creditos-pix-extrato.js';

/**
 * The poll runs every five minutes. A ten-minute lease tolerates a slow Inter
 * read without allowing the next scheduled pickup to overlap it. A process
 * crash leaves the lease in PostgreSQL; a later run reclaims it after expiry.
 */
export const PIX_COBRANCA_RECONCILIATION_LEASE_MS = 10 * 60 * 1000;
export const PIX_COBRANCA_RECONCILIATION_BATCH_SIZE = 100;
/**
 * aperture-s7njl — an expired ATIVA cob with no statement credit is rejected
 * only once the statement had this long after expiry to book a late credit.
 */
export const PIX_EXTRATO_ASSENTAMENTO_MS = 15 * 60 * 1000;
/**
 * aperture-s7njl — how long an unreadable/inconclusive statement keeps an
 * expired ATIVA cob pending (retried every run) before it is rejected with
 * the recoverable statusBruto `ATIVA_EXPIRADA_EXTRATO_INCONCLUSIVO`.
 */
export const PIX_EXTRATO_JANELA_RETENTATIVA_MS = 24 * 60 * 60 * 1000;

export interface ReconciliarCobrancasPixDeps {
  readonly pagamentoRepository: PagamentoRepository;
  readonly pixCobrancaProvider: PixCobrancaProvider;
  readonly pagamentoEventPublisher: PagamentoEventPublisher;
  readonly contribuicaoRepository: ContribuicaoRepository;
  readonly campanhaRepository: CampanhaRepository;
  readonly livroFinanceiroRepository: LivroFinanceiroRepository;
  readonly clock: () => Date;
  readonly observability: Observability;
  readonly pixReceiptNotifier?: PixReceiptNotifier;
  /**
   * aperture-s7njl — Inter statement reader consulted before an expired
   * ATIVA cob is rejected. Null/absent only in fake compositions; the
   * production composition root refuses to bind the real cob adapter
   * without it.
   */
  readonly pixExtratoReader?: PixExtratoReader | null;
  /** Injectable pacing between statement range queries (tests: no-op). */
  readonly esperar?: (ms: number) => Promise<void>;
  readonly lifecyclePaymentFinalized?: import('../checkout/finalizar-pagamento-aprovado.js').FinalizarPagamentoAprovadoDeps['lifecyclePaymentFinalized'];
  /**
   * aperture-4yse9 — optional analytics port. Invoked with the EXACT approved
   * pagamento and Inter's `horario` only when THIS run performed the
   * pendente|processing → aprovado transition (a replay of an already-approved
   * charge does not call it). Never an aggregate; never affects the result or
   * the financial seams — a throwing port is swallowed.
   */
  readonly onPagamentoAprovado?: (fato: {
    readonly pagamento: Pagamento;
    readonly horario: Date;
  }) => Promise<void> | void;
}

export interface ReconciliarCobrancasPixResult {
  readonly claimed: number;
  readonly approved: number;
  readonly rejected: number;
  readonly deferred: number;
  readonly failed: number;
}

type MutableResult = {
  claimed: number;
  approved: number;
  rejected: number;
  deferred: number;
  failed: number;
};

/**
 * Reconciles due Banco Inter PIX charges from authoritative GET /cob reads.
 *
 * No transition is inferred from a webhook payload or local time alone. The
 * repository first leases only persisted, expired Inter intents. Each leased
 * txid is then read exactly once from Inter before an approved/rejected fact is
 * handed to the provider-free bookkeeping seams.
 *
 * Deliberate spec correction: this job does not call `/webhook/callbacks`.
 * That route belongs to a different Inter API product with different scopes
 * and PII-rich payloads; it is not part of the Pix v2 cobrança contract. B4 is
 * therefore bounded to the authoritative GET `/cob/{txid}` reconciliation
 * surface already implemented by PixCobrancaProvider.
 */
export async function reconciliarCobrancasPix(
  deps: ReconciliarCobrancasPixDeps,
): Promise<ReconciliarCobrancasPixResult> {
  const now = deps.clock();
  const leaseUntil = new Date(now.getTime() + PIX_COBRANCA_RECONCILIATION_LEASE_MS);
  const candidates = await deps.pagamentoRepository.claimPixCobrancaReconciliationCandidates({
    now,
    leaseUntil,
    limit: PIX_COBRANCA_RECONCILIATION_BATCH_SIZE,
  });
  const result: MutableResult = {
    claimed: candidates.length,
    approved: 0,
    rejected: 0,
    deferred: 0,
    failed: 0,
  };

  try {
    // Phase 1 — one authoritative GET /cob per leased txid.
    const leituras: Leitura[] = [];
    for (const candidate of candidates) {
      try {
        const authoritative = await deps.pixCobrancaProvider.consultarCobranca(candidate.txid);
        const pagamento =
          authoritative.status === 'ativa'
            ? await deps.pagamentoRepository.findById(candidate.idPagamento)
            : undefined;
        if (authoritative.status === 'ativa' && !pagamento) throw new Error('payment_missing');
        leituras.push({ candidate, authoritative, pagamento });
      } catch (error) {
        registrarFalha(deps, result, candidate, error);
      }
    }

    // Phase 2 — aperture-s7njl: ONE statement walk for every expired ATIVA
    // cob of this run (Inter 429s extrato bursts), before anything is rejected.
    const extrato = await verificarExtratoDasAtivas(deps, leituras);

    // Phase 3 — apply each verified fact.
    for (const leitura of leituras) {
      try {
        await aplicarLeitura(deps, result, leitura, extrato, now);
      } catch (error) {
        registrarFalha(deps, result, leitura.candidate, error);
      }
    }
  } finally {
    for (const candidate of candidates) {
      const released = await deps.pagamentoRepository.releasePixCobrancaReconciliationClaim(
        candidate.idPagamento,
        leaseUntil,
      );
      if (!released) {
        deps.observability.logger.warn('pix_cobranca.reconciliation.lease_not_released', {
          idPagamento: candidate.idPagamento,
          reason: 'lease_replaced_or_already_cleared',
        });
      }
    }
  }

  return result;
}

interface Leitura {
  readonly candidate: PixCobrancaReconciliationCandidate;
  readonly authoritative: ConsultarCobrancaResult;
  /** Loaded only for `ativa` reads (window + amount for the statement). */
  readonly pagamento: Pagamento | undefined;
}

type ExtratoDaRodada = ReadonlyMap<string, VerificacaoCreditoPix> | null;

async function verificarExtratoDasAtivas(
  deps: ReconciliarCobrancasPixDeps,
  leituras: readonly Leitura[],
): Promise<ExtratoDaRodada> {
  if (!deps.pixExtratoReader) return null;
  const janelas: JanelaCobrancaPix[] = [];
  for (const { candidate, authoritative, pagamento } of leituras) {
    if (authoritative.status !== 'ativa' || !pagamento) continue;
    janelas.push({
      txid: candidate.txid,
      criadaEm: pagamento.criadoEm,
      expiraEm: candidate.expiraEm,
      valorCents: pagamento.intencao.composicaoValoresAggregate.totalPaidCents,
    });
  }
  if (janelas.length === 0) return new Map();
  const verificacao = await verificarCreditosPixNoExtrato(
    {
      pixExtratoReader: deps.pixExtratoReader,
      clock: deps.clock,
      ...(deps.esperar ? { esperar: deps.esperar } : {}),
    },
    janelas,
  );
  if (verificacao.falha !== null) {
    deps.observability.logger.warn('pix_cobranca.reconciliation.extrato_indisponivel', {
      reason: verificacao.falha,
      cobrancas: janelas.length,
      consultas: verificacao.consultas,
    });
  }
  return verificacao.porTxid;
}

async function aplicarLeitura(
  deps: ReconciliarCobrancasPixDeps,
  result: MutableResult,
  { candidate, authoritative, pagamento }: Leitura,
  extrato: ExtratoDaRodada,
  now: Date,
): Promise<void> {
  switch (authoritative.status) {
    case 'concluida':
      await aprovar(deps, candidate, {
        id: authoritative.e2eId,
        provedor: 'inter',
        status: 'aprovado',
        amountCents: authoritative.valorPagoCents,
        criadaEm: authoritative.horario,
      });
      result.approved += 1;
      return;

    case 'ativa': {
      if (!pagamento) throw new Error('payment_missing');
      // Without a statement reader (fake/staging composition) the legacy
      // behavior stands. Production refuses to boot without one.
      if (extrato === null) {
        await rejeitar(deps, candidate, pagamento, 'ATIVA_EXPIRADA');
        result.rejected += 1;
        return;
      }
      // With a reader, a missing verdict is never read as "no credit".
      const verificacao: VerificacaoCreditoPix = extrato.get(candidate.txid) ?? {
        tipo: 'inconclusivo',
        motivo: 'extrato_indisponivel',
      };
      await aplicarVerificacaoDoExtrato(deps, result, candidate, pagamento, verificacao, now);
      return;
    }

    case 'removida': {
      const atual = await deps.pagamentoRepository.findById(candidate.idPagamento);
      if (!atual) throw new Error('payment_missing');
      await rejeitar(deps, candidate, atual, 'REMOVIDA');
      result.rejected += 1;
      return;
    }

    case 'desconhecido':
      result.deferred += 1;
      deps.observability.logger.warn('pix_cobranca.reconciliation.deferred', {
        idPagamento: candidate.idPagamento,
        reason: 'unknown_provider_status',
      });
      return;

    default:
      result.deferred += 1;
      deps.observability.logger.warn('pix_cobranca.reconciliation.deferred', {
        idPagamento: candidate.idPagamento,
        reason: 'malformed_provider_status',
      });
  }
}

/**
 * aperture-s7njl — an expired cob that GET /cob still calls ATIVA:
 *   creditado    → approve through the normal verified path, with the
 *                  statement E2E/time as evidence (audit row, same CAS);
 *   ausente      → reject as before, once the statement had time to book;
 *   inconclusivo → keep pending and retry next run (fail safe), until
 *                  {@link PIX_EXTRATO_JANELA_RETENTATIVA_MS} after expiry;
 *                  then reject with a distinct, recoverable statusBruto.
 */
async function aplicarVerificacaoDoExtrato(
  deps: ReconciliarCobrancasPixDeps,
  result: MutableResult,
  candidate: PixCobrancaReconciliationCandidate,
  pagamento: Pagamento,
  verificacao: VerificacaoCreditoPix,
  now: Date,
): Promise<void> {
  const desdeExpiracao = now.getTime() - candidate.expiraEm.getTime();
  switch (verificacao.tipo) {
    case 'creditado': {
      const { credito } = verificacao;
      await aprovar(
        deps,
        candidate,
        {
          id: credito.e2eId,
          provedor: 'inter',
          status: 'aprovado',
          amountCents: credito.valorCents,
          criadaEm: credito.creditadoEm,
          statusBruto: STATUS_BRUTO_CREDITO_EXTRATO,
        },
        { txid: candidate.txid, origem: 'reconciliador', ator: null },
      );
      result.approved += 1;
      deps.observability.logger.info('pix_cobranca.reconciliation.aprovado_por_extrato', {
        idPagamento: candidate.idPagamento,
      });
      return;
    }
    case 'ausente':
      if (desdeExpiracao < PIX_EXTRATO_ASSENTAMENTO_MS) {
        result.deferred += 1;
        deps.observability.logger.info('pix_cobranca.reconciliation.deferred', {
          idPagamento: candidate.idPagamento,
          reason: 'extrato_aguardando_lancamento',
        });
        return;
      }
      await rejeitar(deps, candidate, pagamento, 'ATIVA_EXPIRADA');
      result.rejected += 1;
      return;
    case 'inconclusivo':
      if (desdeExpiracao < PIX_EXTRATO_JANELA_RETENTATIVA_MS) {
        result.deferred += 1;
        deps.observability.logger.warn('pix_cobranca.reconciliation.deferred', {
          idPagamento: candidate.idPagamento,
          reason: `extrato_${verificacao.motivo}`,
        });
        return;
      }
      await rejeitar(deps, candidate, pagamento, 'ATIVA_EXPIRADA_EXTRATO_INCONCLUSIVO');
      result.rejected += 1;
      deps.observability.logger.error(
        'pix_cobranca.reconciliation.rejeitado_extrato_inconclusivo',
        {
          idPagamento: candidate.idPagamento,
          reason: `extrato_${verificacao.motivo}`,
        },
      );
      return;
  }
}

async function aprovar(
  deps: ReconciliarCobrancasPixDeps,
  candidate: PixCobrancaReconciliationCandidate,
  transacao: TransacaoExterna,
  conciliacaoExtrato?: ConciliacaoExtratoAprovacao,
): Promise<void> {
  // aperture-4yse9 — read-only status snapshot for the analytics port.
  const antes = deps.onPagamentoAprovado
    ? await deps.pagamentoRepository.findById(candidate.idPagamento)
    : undefined;
  const finalized = await finalizarPagamentoAprovadoComTransacaoVerificada(
    {
      pagamentoRepository: deps.pagamentoRepository,
      pagamentoEventPublisher: deps.pagamentoEventPublisher,
      contribuicaoRepository: deps.contribuicaoRepository,
      campanhaRepository: deps.campanhaRepository,
      livroFinanceiroRepository: deps.livroFinanceiroRepository,
      clock: deps.clock,
      observability: deps.observability,
      ...(deps.pixReceiptNotifier ? { pixReceiptNotifier: deps.pixReceiptNotifier } : {}),
      lifecyclePaymentFinalized: deps.lifecyclePaymentFinalized,
    },
    {
      idPagamento: candidate.idPagamento,
      transacao,
      ...(conciliacaoExtrato ? { conciliacaoExtrato } : {}),
    },
  );
  if (
    deps.onPagamentoAprovado &&
    (antes?.status === 'pendente' || antes?.status === 'processing')
  ) {
    try {
      await deps.onPagamentoAprovado({
        pagamento: finalized.pagamento,
        horario: transacao.criadaEm,
      });
    } catch {
      // analytics is non-critical: never fails reconciliation.
    }
  }
}

async function rejeitar(
  deps: ReconciliarCobrancasPixDeps,
  candidate: PixCobrancaReconciliationCandidate,
  pagamento: Pagamento,
  statusBruto: 'ATIVA_EXPIRADA' | 'ATIVA_EXPIRADA_EXTRATO_INCONCLUSIVO' | 'REMOVIDA',
): Promise<void> {
  await rejeitarPagamentoComTransacaoVerificada(
    {
      pagamentoRepository: deps.pagamentoRepository,
      pagamentoEventPublisher: deps.pagamentoEventPublisher,
      clock: deps.clock,
      observability: deps.observability,
    },
    {
      idPagamento: candidate.idPagamento,
      transacao: {
        id: candidate.txid,
        provedor: 'inter',
        status: 'rejeitado',
        amountCents: pagamento.intencao.composicaoValoresAggregate.totalPaidCents,
        criadaEm: deps.clock(),
        statusBruto,
      },
    },
  );
}

function registrarFalha(
  deps: ReconciliarCobrancasPixDeps,
  result: MutableResult,
  candidate: PixCobrancaReconciliationCandidate,
  error: unknown,
): void {
  result.failed += 1;
  deps.observability.logger.warn('pix_cobranca.reconciliation.failed', {
    idPagamento: candidate.idPagamento,
    // Provider/user payloads and raw exception messages are deliberately
    // excluded. The category is sufficient for alerting and is NO-PII.
    reason: classifyFailure(error),
  });
}

function classifyFailure(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown_failure';
  if (error.name === 'PixCobrancaTransitoriaError') return 'provider_transient';
  if (error.name === 'ZodError') return 'provider_response_invalid';
  if (error.message === 'payment_missing') return 'payment_missing';
  return 'transition_or_provider_failed';
}
