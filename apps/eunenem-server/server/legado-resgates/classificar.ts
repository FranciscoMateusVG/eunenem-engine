/**
 * Resgates 1.0 — classificação pura dos saldos do EuNeném 1.0 (aperture-gjx7j).
 *
 * Reproduz a matemática do legado (`resgatar-valores/utils.ts`,
 * `WithdrawalConfirmationModal.tsx`, `requestFunds.ts`) sem reinventar a
 * tarifa moderna:
 *   - líquido por pagamento = expectedLiquidPayment→centavos quando > 0,
 *     senão `taxCalculatorJustTransaction` (−10%; cartão −3% −taxa fixa);
 *   - pedido solicitado paga `amount − fee` (o legado grava fee = 367);
 *   - saldo nunca solicitado é pago CHEIO, sem a taxa de 367
 *     (`DEDUZIR_TAXA_RESGATE_NAO_SOLICITADO = false` — decisão do operador
 *     02/12: saldo cheio). Pedidos já solicitados mantêm amount/fee gravados;
 *   - pagamento "aguardando liberação" (status 2) entra no saldo conforme
 *     `REGRA_AGUARDANDO_LIBERACAO` (aperture-2ttnw); o resto fica só visível.
 *
 * Qualquer ambiguidade de dinheiro vira `em_revisao` com motivo; a parte
 * limpa do saldo continua visível (nunca vira zero silencioso).
 */

import { createHash } from 'node:crypto';

export type FamiliaLegado = 'antiga' | 'nova';

export interface PagamentoLegado {
  readonly familia: FamiliaLegado;
  readonly id: number;
  readonly profileId: number | null;
  readonly paymentStatus: number | null;
  readonly paymentType: string;
  readonly price: number | null;
  readonly eunenemFee: number;
  readonly creditCardFixedFee: number | null;
  readonly creditCardVariableFee: number | null;
  readonly expectedLiquidPayment: number;
  readonly amountPaid: number;
  readonly gatewayFixedFee: number;
  readonly gatewayVariableFee: number;
  readonly stripeOrderId: string | null;
  readonly criadoEm: string | null;
  /** Gift shown in the admin detail (item names); not money — never classified or fingerprinted. */
  readonly presente?: string | null;
  /** Giver's name as typed on the legacy payment (`name`). PII: admin detail only. */
  readonly presenteador?: string | null;
}

export interface PedidoLegado {
  readonly familia: FamiliaLegado;
  readonly id: number;
  readonly profileId: number;
  readonly amount: number;
  readonly fee: number;
  readonly status: string;
  readonly platform: string;
  readonly criadoEm: string;
  readonly modificadoEm: string;
}

export interface VinculoLegado {
  readonly familia: FamiliaLegado;
  readonly pedidoId: number;
  readonly pagamentoId: number;
}

export type ClassePagamento =
  | 'disponivel_nao_solicitado'
  | 'solicitado'
  | 'transferido'
  | 'em_revisao'
  | 'aguardando_liberacao'
  | 'aguardando_pagamento'
  | 'estornado';

export type ClassePedido = 'solicitado' | 'transferido' | 'em_revisao';

export interface PagamentoClassificado extends PagamentoLegado {
  readonly brutoCents: number;
  readonly liquidoCents: number;
  readonly classe: ClassePagamento;
  readonly motivos: readonly string[];
  /** `aguardando_liberacao` payment counted into the balance by `REGRA_AGUARDANDO_LIBERACAO`. */
  readonly aguardandoContado: boolean;
}

export interface PedidoClassificado extends PedidoLegado {
  readonly liquidoCents: number;
  readonly classe: ClassePedido;
  readonly motivos: readonly string[];
}

export interface ResumoBeneficiario {
  readonly profileId: number;
  readonly brutoCents: number;
  readonly liquidoSolicitadoCents: number;
  readonly liquidoDisponivelCents: number;
  readonly taxaResgateCents: number;
  readonly saldoOriginalCents: number;
  readonly transferidoLegadoCents: number;
  /** Net of `aguardando_liberacao` payments counted into `saldoOriginalCents`. */
  readonly aguardandoLiberacaoCents: number;
  /** Net of `aguardando_liberacao` payments shown but NOT counted (older than the rule's cutoff). */
  readonly aguardandoLiberacaoAntigoCents: number;
  readonly emRevisao: boolean;
  readonly motivos: readonly string[];
  /**
   * Hash of everything money-relevant for this profile (payments, requests,
   * links, classes, values) — not names or bank data. A baixa booked on a
   * snapshot whose fingerprint differs from the active one needs reconciliation.
   */
  readonly fingerprintFinanceiro: string;
}

export interface SnapshotClassificado {
  readonly pagamentos: PagamentoClassificado[];
  readonly pedidos: PedidoClassificado[];
  readonly beneficiarios: Map<number, ResumoBeneficiario>;
}

/** Taxa de transferência que o legado grava em cada pedido (`fee: 367`). */
export const TAXA_RESGATE_LEGADO_CENTS = 367;

/**
 * Saldo nunca solicitado: deduzir (ou não) uma taxa de resgate por
 * beneficiária, como o legado faria ao solicitar.
 *
 * Operator decision 02/12: saldo cheio — quem nunca solicitou recebe o líquido
 * integral; a taxa de 367 NÃO é deduzida (`taxaResgateCents` fica 0). Pedidos
 * já solicitados continuam pagando `amount − fee` como gravado no legado.
 */
export const DEDUZIR_TAXA_RESGATE_NAO_SOLICITADO: boolean = false;

export interface RegraAguardandoLiberacao {
  /**
   * `aguardando_liberacao` (status 2) payments created on/after this date
   * (YYYY-MM-DD, legacy local time) count into the balance; older ones — and
   * undated ones — are only shown. `null` = never count.
   */
  readonly contarNoSaldoDesde: string | null;
}

/**
 * Regra (c) — decisão do operador 04/12 (aperture-2ttnw): só pagamentos de
 * 2026 entram no saldo; o mais antigo aparece como "Aguardando liberação
 * (antigo)" e não conta. Trocar a regra = mudar esta linha e
 * reimportar (a regra faz parte do hash do import, então o mesmo snapshot
 * é reclassificado em vez de virar no-op).
 */
export const REGRA_AGUARDANDO_LIBERACAO: RegraAguardandoLiberacao = { contarNoSaldoDesde: '2026-01-01' };

const PEDIDO_TRANSFERIDO = new Set(['transferred', 'transfered']);
const PEDIDO_SOLICITADO = new Set(['confirmed', 'user_created', 'created']);

/** `floatToCents` do legado: arredonda; nulo/≤0 vira 0. */
export function floatToCentsLegado(value: number | null | undefined): number {
  if (!value || value <= 0) return 0;
  return Math.round(value * 100);
}

function isCard(paymentType: string): boolean {
  return paymentType.toLowerCase().includes('credit');
}

/** Valor líquido que o legado usaria ao solicitar o resgate deste pagamento. */
export function liquidoPagamentoCents(p: PagamentoLegado): number {
  const expected = floatToCentsLegado(p.expectedLiquidPayment);
  if (expected) return expected;
  const price = floatToCentsLegado(p.price);
  let liquido = price - Math.round(price * 0.1);
  if (isCard(p.paymentType)) {
    liquido = liquido - Math.round(price * 0.03) - floatToCentsLegado(p.creditCardFixedFee);
  }
  return liquido;
}

const chave = (familia: FamiliaLegado, id: number) => `${familia}:${id}`;

/** Stable identity keys of a payment: `familia:id` and, when present, `provedor:<id>`. */
export function chavesIdentidade(p: PagamentoLegado): string[] {
  return [`${p.familia}:${p.id}`, ...(p.stripeOrderId ? [`provedor:${p.stripeOrderId}`] : [])];
}

/** Values the legacy math cannot be trusted with (originals stay preserved). */
function valoresInconsistentes(p: PagamentoLegado): boolean {
  const bruto = floatToCentsLegado(p.price);
  const liquido = liquidoPagamentoCents(p);
  return (
    p.price === null ||
    p.price < 0 ||
    p.expectedLiquidPayment < 0 ||
    p.eunenemFee < 0 ||
    (p.creditCardFixedFee ?? 0) < 0 ||
    (p.creditCardVariableFee ?? 0) < 0 ||
    p.amountPaid < -1 ||
    p.gatewayFixedFee < -1 ||
    p.gatewayVariableFee < -1 ||
    liquido <= 0 ||
    liquido > bruto
  );
}

function aguardandoRecente(p: PagamentoLegado, regra: RegraAguardandoLiberacao): boolean {
  return (
    p.paymentStatus === 2 &&
    regra.contarNoSaldoDesde !== null &&
    p.criadoEm !== null &&
    p.criadoEm.slice(0, 10) >= regra.contarNoSaldoDesde
  );
}

export function classificarSnapshot(input: {
  pagamentos: readonly PagamentoLegado[];
  pedidos: readonly PedidoLegado[];
  vinculos: readonly VinculoLegado[];
  /**
   * Owner (legacy profile) recorded for each identity key in EARLIER snapshots.
   * A payment whose owner changed is never re-offered: both profiles go to review.
   */
  donosAnteriores?: ReadonlyMap<string, number>;
  regraAguardando?: RegraAguardandoLiberacao;
}): SnapshotClassificado {
  const regraAguardando = input.regraAguardando ?? REGRA_AGUARDANDO_LIBERACAO;
  const pedidosPorChave = new Map(input.pedidos.map((p) => [chave(p.familia, p.id), p]));
  const pagamentosPorChave = new Map(input.pagamentos.map((p) => [chave(p.familia, p.id), p]));
  const pedidosDoPagamento = new Map<string, string[]>();
  const itensDoPedido = new Map<string, string[]>();
  for (const vinculo of input.vinculos) {
    const pg = chave(vinculo.familia, vinculo.pagamentoId);
    const pd = chave(vinculo.familia, vinculo.pedidoId);
    pedidosDoPagamento.set(pg, [...(pedidosDoPagamento.get(pg) ?? []), pd]);
    itensDoPedido.set(pd, [...(itensDoPedido.get(pd) ?? []), pg]);
  }

  const porProvedor = new Map<string, PagamentoLegado[]>();
  for (const p of input.pagamentos) {
    if (!p.stripeOrderId) continue;
    porProvedor.set(p.stripeOrderId, [...(porProvedor.get(p.stripeOrderId) ?? []), p]);
  }
  const donosAnteriores = input.donosAnteriores ?? new Map<string, number>();
  const perfisComPagamentoReatribuido = new Set<number>();

  // 1. Pagamentos, isoladamente.
  const motivosPagamento = new Map<string, string[]>();
  const classePagamento = new Map<string, ClassePagamento>();
  for (const p of input.pagamentos) {
    const k = chave(p.familia, p.id);
    const motivos: string[] = [];
    const pedidos = pedidosDoPagamento.get(k) ?? [];
    let classe: ClassePagamento;
    const mesmoProvedor = p.stripeOrderId ? (porProvedor.get(p.stripeOrderId) ?? []) : [];
    if (mesmoProvedor.length > 1) {
      motivos.push(
        new Set(mesmoProvedor.map((x) => x.familia)).size > 1 ? 'duplicado_entre_familias' : 'provedor_duplicado',
      );
    }
    for (const id of chavesIdentidade(p)) {
      const dono = donosAnteriores.get(id);
      if (dono !== undefined && dono !== p.profileId) {
        if (!motivos.includes('pagamento_reatribuido')) motivos.push('pagamento_reatribuido');
        perfisComPagamentoReatribuido.add(dono);
      }
    }
    const contaNoSaldo = p.paymentStatus === 4 || aguardandoRecente(p, regraAguardando);
    if ((contaNoSaldo || pedidos.length > 0) && valoresInconsistentes(p)) {
      motivos.push('valores_inconsistentes');
    }
    // A counted awaiting-release payment the legacy already paid in part is never re-offered whole.
    if (aguardandoRecente(p, regraAguardando) && p.amountPaid > 0) motivos.push('pago_parcial');
    if ((p.paymentStatus === 1 || p.paymentStatus === 2) && pedidos.length > 0) {
      motivos.push('item_nao_disponivel_em_pedido');
    }
    if (p.paymentStatus === 1) classe = 'aguardando_pagamento';
    else if (p.paymentStatus === 2) classe = 'aguardando_liberacao';
    else if (p.paymentStatus === 6) {
      classe = 'estornado';
      if (pedidos.length > 0) motivos.push('item_estornado_em_pedido');
    } else if (p.paymentStatus !== 4) {
      classe = 'em_revisao';
      motivos.push('status_pagamento_desconhecido');
    } else if (pedidos.length === 0) {
      classe = 'disponivel_nao_solicitado';
      if (p.amountPaid > 0) motivos.push('pago_parcial');
      if (p.familia === 'antiga' && p.paymentType === 'boleto') motivos.push('boleto_oculto_no_legado');
    } else if (new Set(pedidos).size > 1 || pedidos.length > 1) {
      classe = 'em_revisao';
      motivos.push('multiplos_pedidos');
    } else {
      const pedido = pedidosPorChave.get(pedidos[0] as string);
      if (!pedido) {
        classe = 'em_revisao';
        motivos.push('pedido_inexistente');
      } else if (pedido.profileId !== p.profileId) {
        classe = 'em_revisao';
        motivos.push('pedido_de_outro_profile');
      } else if (PEDIDO_TRANSFERIDO.has(pedido.status)) {
        classe = 'transferido';
      } else if (PEDIDO_SOLICITADO.has(pedido.status)) {
        classe = 'solicitado';
        if (p.amountPaid > 0) motivos.push('pago_parcial');
      } else {
        classe = 'em_revisao';
        motivos.push(`pedido_${pedido.status || 'sem_status'}`);
      }
    }
    if (motivos.length > 0) classe = 'em_revisao';
    motivosPagamento.set(k, motivos);
    classePagamento.set(k, classe);
  }

  // 2. Pedidos: herdam a revisão dos itens e checam valor/taxa.
  const pedidosClassificados: PedidoClassificado[] = input.pedidos.map((pd) => {
    const k = chave(pd.familia, pd.id);
    const itens = itensDoPedido.get(k) ?? [];
    const motivos: string[] = [];
    const transferido = PEDIDO_TRANSFERIDO.has(pd.status);
    if (itens.length === 0) motivos.push('pedido_sem_itens');
    if (itens.some((i) => !pagamentosPorChave.has(i))) motivos.push('item_inexistente');
    if (!transferido && !PEDIDO_SOLICITADO.has(pd.status)) motivos.push(`pedido_${pd.status || 'sem_status'}`);
    if (itens.some((i) => (motivosPagamento.get(i)?.length ?? 0) > 0 || classePagamento.get(i) === 'em_revisao')) {
      motivos.push('item_em_revisao');
    }
    if (!transferido) {
      if (pd.fee !== TAXA_RESGATE_LEGADO_CENTS) motivos.push('taxa_divergente');
      const somaItens = itens.reduce((acc, i) => {
        const pg = pagamentosPorChave.get(i);
        return acc + (pg ? liquidoPagamentoCents(pg) : 0);
      }, 0);
      if (itens.length > 0 && somaItens !== pd.amount) motivos.push('divergencia_valor_pedido');
    }
    const classe: ClassePedido = motivos.length > 0 ? 'em_revisao' : transferido ? 'transferido' : 'solicitado';
    return { ...pd, liquidoCents: pd.amount - pd.fee, classe, motivos };
  });

  // Pedido em revisão contamina todos os seus itens.
  for (const pd of pedidosClassificados) {
    if (pd.classe !== 'em_revisao') continue;
    for (const i of itensDoPedido.get(chave(pd.familia, pd.id)) ?? []) {
      if (classePagamento.get(i) !== 'em_revisao') {
        classePagamento.set(i, 'em_revisao');
        motivosPagamento.set(i, [...(motivosPagamento.get(i) ?? []), 'pedido_em_revisao']);
      }
    }
  }

  const pagamentosClassificados: PagamentoClassificado[] = input.pagamentos.map((p) => {
    const k = chave(p.familia, p.id);
    const classe = classePagamento.get(k) as ClassePagamento;
    return {
      ...p,
      brutoCents: floatToCentsLegado(p.price),
      liquidoCents: liquidoPagamentoCents(p),
      classe,
      motivos: motivosPagamento.get(k) ?? [],
      aguardandoContado: classe === 'aguardando_liberacao' && aguardandoRecente(p, regraAguardando),
    };
  });

  // 3. Resumo por beneficiária (profile legado).
  const acc = new Map<
    number,
    {
      bruto: number;
      solicitado: number;
      disponivel: number;
      transferido: number;
      aguardando: number;
      aguardandoAntigo: number;
      motivos: Set<string>;
      financeiro: string[];
    }
  >();
  const get = (profileId: number) => {
    let a = acc.get(profileId);
    if (!a) {
      a = {
        bruto: 0,
        solicitado: 0,
        disponivel: 0,
        transferido: 0,
        aguardando: 0,
        aguardandoAntigo: 0,
        motivos: new Set(),
        financeiro: [],
      };
      acc.set(profileId, a);
    }
    return a;
  };
  for (const p of pagamentosClassificados) {
    if (p.profileId === null) continue;
    const a = get(p.profileId);
    for (const m of p.motivos) a.motivos.add(m);
    const pedidosDoItem = [...(pedidosDoPagamento.get(chave(p.familia, p.id)) ?? [])].sort().join(',');
    a.financeiro.push(
      [
        'P', p.familia, p.id, p.paymentStatus, p.paymentType, p.classe, p.brutoCents, p.liquidoCents, p.amountPaid, pedidosDoItem, p.stripeOrderId ?? '',
        // Only counted payments add a field, so every other profile keeps its fingerprint.
        ...(p.aguardandoContado ? ['aguardando_contado'] : []),
      ].join('|'),
    );
    if (p.classe === 'disponivel_nao_solicitado') {
      a.disponivel += p.liquidoCents;
      a.bruto += p.brutoCents;
    } else if (p.classe === 'solicitado') {
      a.bruto += p.brutoCents;
    } else if (p.aguardandoContado) {
      a.aguardando += p.liquidoCents;
      a.bruto += p.brutoCents;
    } else if (p.classe === 'aguardando_liberacao') {
      a.aguardandoAntigo += p.liquidoCents;
    }
  }
  for (const profileId of perfisComPagamentoReatribuido) get(profileId).motivos.add('pagamento_reatribuido');
  for (const pd of pedidosClassificados) {
    const a = get(pd.profileId);
    for (const m of pd.motivos) a.motivos.add(m);
    a.financeiro.push(['R', pd.familia, pd.id, pd.status, pd.amount, pd.fee, pd.classe].join('|'));
    if (pd.classe === 'solicitado') a.solicitado += pd.liquidoCents;
    if (pd.classe === 'transferido') a.transferido += pd.liquidoCents;
  }

  const beneficiarios = new Map<number, ResumoBeneficiario>();
  for (const [profileId, a] of acc) {
    const taxa = DEDUZIR_TAXA_RESGATE_NAO_SOLICITADO && a.disponivel > 0 ? TAXA_RESGATE_LEGADO_CENTS : 0;
    beneficiarios.set(profileId, {
      profileId,
      brutoCents: a.bruto,
      liquidoSolicitadoCents: a.solicitado,
      liquidoDisponivelCents: a.disponivel,
      taxaResgateCents: taxa,
      saldoOriginalCents: a.solicitado + Math.max(0, a.disponivel - taxa) + a.aguardando,
      transferidoLegadoCents: a.transferido,
      aguardandoLiberacaoCents: a.aguardando,
      aguardandoLiberacaoAntigoCents: a.aguardandoAntigo,
      emRevisao: a.motivos.size > 0,
      motivos: [...a.motivos].sort(),
      fingerprintFinanceiro: createHash('sha256').update(a.financeiro.sort().join('\n')).digest('hex'),
    });
  }

  return { pagamentos: pagamentosClassificados, pedidos: pedidosClassificados, beneficiarios };
}
