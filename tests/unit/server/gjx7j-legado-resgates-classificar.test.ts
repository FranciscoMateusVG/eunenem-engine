import { describe, expect, it } from 'vitest';
import {
  classificarSnapshot,
  floatToCentsLegado,
  liquidoPagamentoCents,
  type PagamentoLegado,
  type PedidoLegado,
  REGRA_AGUARDANDO_LIBERACAO,
  TAXA_RESGATE_LEGADO_CENTS,
  type VinculoLegado,
} from '../../../apps/eunenem-server/server/legado-resgates/classificar.js';

/** Synthetic fixtures only (§5). Values chosen to exercise the legacy math. */
function pagamento(
  over: Partial<PagamentoLegado> & Pick<PagamentoLegado, 'familia' | 'id'>,
): PagamentoLegado {
  return {
    profileId: 1,
    paymentStatus: 4,
    paymentType: 'pix',
    price: 100,
    eunenemFee: 10,
    creditCardFixedFee: null,
    creditCardVariableFee: null,
    expectedLiquidPayment: 0,
    amountPaid: -1,
    gatewayFixedFee: -1,
    gatewayVariableFee: -1,
    stripeOrderId: null,
    criadoEm: null,
    ...over,
  };
}
function pedido(over: Partial<PedidoLegado> & Pick<PedidoLegado, 'familia' | 'id'>): PedidoLegado {
  return {
    profileId: 1,
    amount: 9000,
    fee: TAXA_RESGATE_LEGADO_CENTS,
    status: 'confirmed',
    platform: 'none',
    criadoEm: '2025-01-01 00:00:00',
    modificadoEm: '2025-01-01 00:00:00',
    ...over,
  };
}
const v = (familia: 'antiga' | 'nova', pedidoId: number, pagamentoId: number): VinculoLegado => ({
  familia,
  pedidoId,
  pagamentoId,
});

describe('legacy net math (reproduced from resgatar-valores/utils.ts)', () => {
  it('floatToCents rounds and floors non-positive to 0', () => {
    expect(floatToCentsLegado(38.79)).toBe(3879);
    expect(floatToCentsLegado(0.005)).toBe(1);
    expect(floatToCentsLegado(0)).toBe(0);
    expect(floatToCentsLegado(-5)).toBe(0);
    expect(floatToCentsLegado(null)).toBe(0);
  });

  it('uses expectedLiquidPayment when > 0', () => {
    expect(
      liquidoPagamentoCents(
        pagamento({ familia: 'nova', id: 1, price: 100, expectedLiquidPayment: 87.5 }),
      ),
    ).toBe(8750);
  });

  it('pix without expectedLiquidPayment: price − round(10%)', () => {
    // taxCalculatorJustTransaction: 38790 − round(3879) = 34911
    expect(liquidoPagamentoCents(pagamento({ familia: 'nova', id: 1, price: 387.9 }))).toBe(34911);
  });

  it('card without expectedLiquidPayment: price − round(10%) − round(3%) − fixed fee', () => {
    // 15050 − 1505 − 452 (round(451.5)) − 120 = 12973
    expect(
      liquidoPagamentoCents(
        pagamento({
          familia: 'antiga',
          id: 1,
          price: 150.5,
          paymentType: 'credit_card',
          creditCardFixedFee: 1.2,
        }),
      ),
    ).toBe(12973);
  });
});

describe('classificarSnapshot', () => {
  it('available, never requested: pays the FULL net balance, no 367 fee (operator decision 02/12)', () => {
    const r = classificarSnapshot({
      pagamentos: [
        pagamento({ familia: 'nova', id: 1, expectedLiquidPayment: 50 }),
        pagamento({ familia: 'nova', id: 2, expectedLiquidPayment: 30 }),
      ],
      pedidos: [],
      vinculos: [],
    });
    expect(r.pagamentos.map((p) => p.classe)).toEqual([
      'disponivel_nao_solicitado',
      'disponivel_nao_solicitado',
    ]);
    const b = r.beneficiarios.get(1);
    expect(b).toMatchObject({
      liquidoDisponivelCents: 8000,
      taxaResgateCents: 0,
      liquidoSolicitadoCents: 0,
      saldoOriginalCents: 8000,
      emRevisao: false,
    });
  });

  it('available below the legacy fee is still paid in full (no floor-to-zero)', () => {
    const r = classificarSnapshot({
      pagamentos: [pagamento({ familia: 'nova', id: 1, expectedLiquidPayment: 2 })],
      pedidos: [],
      vinculos: [],
    });
    expect(r.beneficiarios.get(1)).toMatchObject({ taxaResgateCents: 0, saldoOriginalCents: 200 });
  });

  it('requested + never-requested: only the request keeps its recorded fee', () => {
    const r = classificarSnapshot({
      pagamentos: [
        pagamento({ familia: 'antiga', id: 7, expectedLiquidPayment: 50 }),
        pagamento({ familia: 'nova', id: 9, expectedLiquidPayment: 30 }),
      ],
      pedidos: [pedido({ familia: 'antiga', id: 3, amount: 5000, status: 'confirmed' })],
      vinculos: [v('antiga', 3, 7)],
    });
    expect(r.beneficiarios.get(1)).toMatchObject({
      liquidoSolicitadoCents: 5000 - 367,
      liquidoDisponivelCents: 3000,
      taxaResgateCents: 0,
      saldoOriginalCents: 5000 - 367 + 3000,
      emRevisao: false,
    });
  });

  it('confirmed request is payable as amount − fee; confirmed is NOT transferred', () => {
    const r = classificarSnapshot({
      pagamentos: [
        pagamento({ familia: 'antiga', id: 7, expectedLiquidPayment: 50 }),
        pagamento({ familia: 'antiga', id: 8, expectedLiquidPayment: 40 }),
      ],
      pedidos: [pedido({ familia: 'antiga', id: 3, amount: 9000, status: 'confirmed' })],
      vinculos: [v('antiga', 3, 7), v('antiga', 3, 8)],
    });
    expect(r.pagamentos.every((p) => p.classe === 'solicitado')).toBe(true);
    expect(r.pedidos[0]?.classe).toBe('solicitado');
    expect(r.beneficiarios.get(1)).toMatchObject({
      liquidoSolicitadoCents: 9000 - 367,
      saldoOriginalCents: 9000 - 367,
      taxaResgateCents: 0,
      emRevisao: false,
    });
  });

  it('transferred and the old spelling transfered are history, never re-offered', () => {
    const r = classificarSnapshot({
      pagamentos: [
        pagamento({ familia: 'antiga', id: 1, expectedLiquidPayment: 50 }),
        pagamento({ familia: 'nova', id: 1, expectedLiquidPayment: 60 }),
      ],
      pedidos: [
        pedido({ familia: 'antiga', id: 1, amount: 5000, status: 'transfered' }),
        pedido({ familia: 'nova', id: 1, amount: 6000, status: 'transferred' }),
      ],
      vinculos: [v('antiga', 1, 1), v('nova', 1, 1)],
    });
    expect(r.pagamentos.map((p) => p.classe)).toEqual(['transferido', 'transferido']);
    expect(r.beneficiarios.get(1)).toMatchObject({
      saldoOriginalCents: 0,
      transferidoLegadoCents: 5000 - 367 + 6000 - 367,
      emRevisao: false,
    });
  });

  it('same numeric id in both families stays distinct (namespaced)', () => {
    const r = classificarSnapshot({
      pagamentos: [
        pagamento({ familia: 'antiga', id: 5, expectedLiquidPayment: 10 }),
        pagamento({ familia: 'nova', id: 5, expectedLiquidPayment: 20 }),
      ],
      pedidos: [pedido({ familia: 'nova', id: 9, amount: 2000 })],
      vinculos: [v('nova', 9, 5)],
    });
    const byKey = Object.fromEntries(r.pagamentos.map((p) => [`${p.familia}:${p.id}`, p.classe]));
    expect(byKey).toEqual({ 'antiga:5': 'disponivel_nao_solicitado', 'nova:5': 'solicitado' });
  });

  it('pending and refunded payments are not payable', () => {
    const r = classificarSnapshot({
      pagamentos: [
        pagamento({ familia: 'nova', id: 1, paymentStatus: 1 }),
        pagamento({ familia: 'nova', id: 2, paymentStatus: 2 }),
        pagamento({ familia: 'nova', id: 3, paymentStatus: 6 }),
      ],
      pedidos: [],
      vinculos: [],
    });
    expect(r.pagamentos.map((p) => p.classe)).toEqual([
      'aguardando_pagamento',
      'aguardando_liberacao',
      'estornado',
    ]);
    expect(r.beneficiarios.get(1)?.saldoOriginalCents).toBe(0);
  });

  it.each([
    ['unknown'],
    ['failed'],
    ['invalid'],
    ['canceled'],
  ])('request with status %s puts the beneficiary under review', (status) => {
    const r = classificarSnapshot({
      pagamentos: [pagamento({ familia: 'nova', id: 1, expectedLiquidPayment: 50 })],
      pedidos: [pedido({ familia: 'nova', id: 1, amount: 5000, status })],
      vinculos: [v('nova', 1, 1)],
    });
    expect(r.pagamentos[0]?.classe).toBe('em_revisao');
    expect(r.beneficiarios.get(1)).toMatchObject({ emRevisao: true });
    expect(r.beneficiarios.get(1)?.motivos).toContain(`pedido_${status}`);
  });

  it('one payment linked to two requests → review (both requests)', () => {
    const r = classificarSnapshot({
      pagamentos: [pagamento({ familia: 'antiga', id: 1, expectedLiquidPayment: 50 })],
      pedidos: [
        pedido({ familia: 'antiga', id: 1, amount: 5000 }),
        pedido({ familia: 'antiga', id: 2, amount: 5000 }),
      ],
      vinculos: [v('antiga', 1, 1), v('antiga', 2, 1)],
    });
    expect(r.pagamentos[0]?.motivos).toContain('multiplos_pedidos');
    expect(r.pedidos.map((p) => p.classe)).toEqual(['em_revisao', 'em_revisao']);
    expect(r.beneficiarios.get(1)?.emRevisao).toBe(true);
  });

  it('partially paid (amount_paid > 0) on an open request → review', () => {
    const r = classificarSnapshot({
      pagamentos: [
        pagamento({ familia: 'nova', id: 1, expectedLiquidPayment: 50, amountPaid: 2000 }),
      ],
      pedidos: [pedido({ familia: 'nova', id: 1, amount: 5000 })],
      vinculos: [v('nova', 1, 1)],
    });
    expect(r.pagamentos[0]?.motivos).toContain('pago_parcial');
    expect(r.beneficiarios.get(1)?.emRevisao).toBe(true);
  });

  it('request amount diverging from Σ item nets → review', () => {
    const r = classificarSnapshot({
      pagamentos: [pagamento({ familia: 'nova', id: 1, expectedLiquidPayment: 50 })],
      pedidos: [pedido({ familia: 'nova', id: 1, amount: 5100 })],
      vinculos: [v('nova', 1, 1)],
    });
    expect(r.pedidos[0]?.motivos).toContain('divergencia_valor_pedido');
    expect(r.beneficiarios.get(1)?.emRevisao).toBe(true);
  });

  it('request fee different from 367 → review', () => {
    const r = classificarSnapshot({
      pagamentos: [pagamento({ familia: 'nova', id: 1, expectedLiquidPayment: 50 })],
      pedidos: [pedido({ familia: 'nova', id: 1, amount: 5000, fee: -1 })],
      vinculos: [v('nova', 1, 1)],
    });
    expect(r.pedidos[0]?.motivos).toContain('taxa_divergente');
  });

  it('refunded item inside a request → review', () => {
    const r = classificarSnapshot({
      pagamentos: [
        pagamento({ familia: 'nova', id: 1, paymentStatus: 6, expectedLiquidPayment: 50 }),
      ],
      pedidos: [pedido({ familia: 'nova', id: 1, amount: 5000 })],
      vinculos: [v('nova', 1, 1)],
    });
    expect(r.pagamentos[0]?.motivos).toContain('item_estornado_em_pedido');
    expect(r.beneficiarios.get(1)?.emRevisao).toBe(true);
  });

  it('same provider id in both families (cross-family duplicate) → review, not summed twice', () => {
    const r = classificarSnapshot({
      pagamentos: [
        pagamento({ familia: 'antiga', id: 1, expectedLiquidPayment: 50, stripeOrderId: 'pi_dup' }),
        pagamento({ familia: 'nova', id: 2, expectedLiquidPayment: 50, stripeOrderId: 'pi_dup' }),
      ],
      pedidos: [],
      vinculos: [],
    });
    expect(r.pagamentos.map((p) => p.motivos)).toEqual([
      ['duplicado_entre_familias'],
      ['duplicado_entre_familias'],
    ]);
    expect(r.beneficiarios.get(1)).toMatchObject({ emRevisao: true, liquidoDisponivelCents: 0 });
  });

  it('request with no items → review', () => {
    const r = classificarSnapshot({
      pagamentos: [],
      pedidos: [pedido({ familia: 'antiga', id: 1, amount: 5000 })],
      vinculos: [],
    });
    expect(r.pedidos[0]?.motivos).toContain('pedido_sem_itens');
    expect(r.beneficiarios.get(1)?.emRevisao).toBe(true);
  });

  it('old-family boleto was hidden from the legacy UI → review', () => {
    const r = classificarSnapshot({
      pagamentos: [
        pagamento({ familia: 'antiga', id: 1, paymentType: 'boleto', expectedLiquidPayment: 50 }),
      ],
      pedidos: [],
      vinculos: [],
    });
    expect(r.pagamentos[0]?.motivos).toContain('boleto_oculto_no_legado');
  });

  it('review keeps the clean part of the balance visible (not zeroed)', () => {
    const r = classificarSnapshot({
      pagamentos: [
        pagamento({ familia: 'nova', id: 1, expectedLiquidPayment: 50 }),
        pagamento({ familia: 'nova', id: 2, expectedLiquidPayment: 50 }),
      ],
      pedidos: [pedido({ familia: 'nova', id: 1, amount: 5000, status: 'unknown' })],
      vinculos: [v('nova', 1, 2)],
    });
    expect(r.beneficiarios.get(1)).toMatchObject({
      emRevisao: true,
      saldoOriginalCents: 5000,
    });
  });

  it('gross and fees are reported for payable classes', () => {
    const r = classificarSnapshot({
      pagamentos: [pagamento({ familia: 'nova', id: 1, price: 100, expectedLiquidPayment: 87.5 })],
      pedidos: [],
      vinculos: [],
    });
    expect(r.pagamentos[0]).toMatchObject({ brutoCents: 10000, liquidoCents: 8750 });
    expect(r.beneficiarios.get(1)?.brutoCents).toBe(10000);
  });

  // Review findings on #316 (sunset-reviewer).
  it.each([
    1, 2,
  ])('confirmed request with a linked payment in status %s → review', (paymentStatus) => {
    const r = classificarSnapshot({
      pagamentos: [pagamento({ familia: 'nova', id: 1, paymentStatus, expectedLiquidPayment: 90 })],
      pedidos: [pedido({ familia: 'nova', id: 1, amount: 9000 })],
      vinculos: [v('nova', 1, 1)],
    });
    expect(r.pagamentos[0]?.motivos).toContain('item_nao_disponivel_em_pedido');
    expect(r.beneficiarios.get(1)).toMatchObject({ emRevisao: true, liquidoSolicitadoCents: 0 });
  });

  it('request with an orphan item (payment missing) → review even if the amount matches', () => {
    const r = classificarSnapshot({
      pagamentos: [pagamento({ familia: 'antiga', id: 1, expectedLiquidPayment: 90 })],
      pedidos: [pedido({ familia: 'antiga', id: 1, amount: 9000 })],
      vinculos: [v('antiga', 1, 1), v('antiga', 1, 999)],
    });
    expect(r.pedidos[0]?.motivos).toContain('item_inexistente');
    expect(r.beneficiarios.get(1)).toMatchObject({ emRevisao: true, liquidoSolicitadoCents: 0 });
  });

  it('duplicate provider id within one family → review', () => {
    const r = classificarSnapshot({
      pagamentos: [
        pagamento({ familia: 'nova', id: 1, expectedLiquidPayment: 90, stripeOrderId: 'cs_syn' }),
        pagamento({ familia: 'nova', id: 2, expectedLiquidPayment: 90, stripeOrderId: 'cs_syn' }),
      ],
      pedidos: [],
      vinculos: [],
    });
    expect(r.pagamentos.map((p) => p.motivos)).toEqual([
      ['provedor_duplicado'],
      ['provedor_duplicado'],
    ]);
    expect(r.beneficiarios.get(1)).toMatchObject({ emRevisao: true, saldoOriginalCents: 0 });
  });

  it.each([
    [{ price: -100, expectedLiquidPayment: 90 }],
    [{ price: 100, expectedLiquidPayment: 200 }],
    [{ price: 100, expectedLiquidPayment: -5 }],
    [{ price: 1, expectedLiquidPayment: 0, paymentType: 'credit_card', creditCardFixedFee: 5 }],
    [{ amountPaid: -7 }],
    [{ gatewayFixedFee: -3 }],
  ])('inconsistent values %o are preserved but quarantined', (money) => {
    const r = classificarSnapshot({
      pagamentos: [pagamento({ familia: 'nova', id: 1, ...money })],
      pedidos: [],
      vinculos: [],
    });
    expect(r.pagamentos[0]?.motivos).toContain('valores_inconsistentes');
    expect(r.beneficiarios.get(1)).toMatchObject({ emRevisao: true, saldoOriginalCents: 0 });
  });

  it('a payment owned by another profile in an earlier snapshot → both profiles under review', () => {
    const r = classificarSnapshot({
      pagamentos: [
        pagamento({
          familia: 'nova',
          id: 42,
          profileId: 12,
          expectedLiquidPayment: 90,
          stripeOrderId: 'cs_42',
        }),
      ],
      pedidos: [],
      vinculos: [],
      donosAnteriores: new Map([['nova:42', 11]]),
    });
    expect(r.pagamentos[0]?.motivos).toContain('pagamento_reatribuido');
    expect(r.beneficiarios.get(12)).toMatchObject({ emRevisao: true, saldoOriginalCents: 0 });
    expect(r.beneficiarios.get(11)).toMatchObject({ emRevisao: true, saldoOriginalCents: 0 });
  });

  it('provider id previously seen under another profile (new legacy id) → review', () => {
    const r = classificarSnapshot({
      pagamentos: [
        pagamento({
          familia: 'nova',
          id: 77,
          profileId: 12,
          expectedLiquidPayment: 90,
          stripeOrderId: 'cs_42',
        }),
      ],
      pedidos: [],
      vinculos: [],
      donosAnteriores: new Map([['provedor:cs_42', 11]]),
    });
    expect(r.pagamentos[0]?.motivos).toContain('pagamento_reatribuido');
    expect(r.beneficiarios.get(11)?.emRevisao).toBe(true);
  });

  it('same owner as before is not a reassignment', () => {
    const r = classificarSnapshot({
      pagamentos: [
        pagamento({
          familia: 'nova',
          id: 42,
          profileId: 11,
          expectedLiquidPayment: 90,
          stripeOrderId: 'cs_42',
        }),
      ],
      pedidos: [],
      vinculos: [],
      donosAnteriores: new Map([
        ['nova:42', 11],
        ['provedor:cs_42', 11],
      ]),
    });
    expect(r.beneficiarios.get(11)?.emRevisao).toBe(false);
  });

  it('financial fingerprint changes when the provider id of a payment is substituted', () => {
    const fp = (stripeOrderId: string | null) =>
      classificarSnapshot({
        pagamentos: [
          pagamento({ familia: 'nova', id: 1, expectedLiquidPayment: 90, stripeOrderId }),
        ],
        pedidos: [],
        vinculos: [],
      }).beneficiarios.get(1)?.fingerprintFinanceiro;
    expect(fp('cs_a')).toBe(fp('cs_a'));
    expect(fp('cs_a')).not.toBe(fp('cs_b'));
    expect(fp(null)).not.toBe(fp('cs_a'));
  });
});

describe('aguardando liberação (status 2) — rule (c), aperture-2ttnw', () => {
  const aguardando = (id: number, criadoEm: string | null, over: Partial<PagamentoLegado> = {}) =>
    pagamento({
      familia: 'nova',
      id,
      paymentStatus: 2,
      price: 100,
      expectedLiquidPayment: 90,
      criadoEm,
      ...over,
    });

  it('default rule (operator 04/12) counts only payments created from 2026-01-01; older ones are shown, not counted', () => {
    expect(REGRA_AGUARDANDO_LIBERACAO).toEqual({ contarNoSaldoDesde: '2026-01-01' });
    const r = classificarSnapshot({
      pagamentos: [
        pagamento({ familia: 'nova', id: 1, expectedLiquidPayment: 50 }),
        aguardando(2, '2026-01-01 00:00:00'),
        aguardando(3, '2026-11-30 23:59:59', { expectedLiquidPayment: 80 }),
        aguardando(4, '2025-12-31 23:59:59', { expectedLiquidPayment: 70 }),
        aguardando(5, null, { expectedLiquidPayment: 60 }),
      ],
      pedidos: [],
      vinculos: [],
    });
    expect(r.pagamentos.map((p) => [p.id, p.classe, p.aguardandoContado])).toEqual([
      [1, 'disponivel_nao_solicitado', false],
      [2, 'aguardando_liberacao', true],
      [3, 'aguardando_liberacao', true],
      [4, 'aguardando_liberacao', false],
      // No date ⇒ cannot prove it is recent ⇒ not counted.
      [5, 'aguardando_liberacao', false],
    ]);
    expect(r.beneficiarios.get(1)).toMatchObject({
      emRevisao: false,
      liquidoDisponivelCents: 5000,
      aguardandoLiberacaoCents: 9000 + 8000,
      aguardandoLiberacaoAntigoCents: 7000 + 6000,
      brutoCents: 10000 * 3,
      saldoOriginalCents: 5000 + 9000 + 8000,
    });
  });

  it('flipping the rule to "never" restores the previous balances exactly', () => {
    const input = {
      pagamentos: [
        pagamento({ familia: 'nova', id: 1, expectedLiquidPayment: 50 }),
        aguardando(2, '2026-01-01 00:00:00'),
      ],
      pedidos: [],
      vinculos: [],
    };
    const nunca = classificarSnapshot({ ...input, regraAguardando: { contarNoSaldoDesde: null } });
    expect(nunca.pagamentos[1]).toMatchObject({
      classe: 'aguardando_liberacao',
      aguardandoContado: false,
    });
    expect(nunca.beneficiarios.get(1)).toMatchObject({
      saldoOriginalCents: 5000,
      brutoCents: 10000,
      aguardandoLiberacaoCents: 0,
      aguardandoLiberacaoAntigoCents: 9000,
    });
    const sem = classificarSnapshot({
      ...input,
      pagamentos: [input.pagamentos[0] as PagamentoLegado],
    });
    // The fingerprint only moves for profiles that actually have a counted payment.
    expect(nunca.beneficiarios.get(1)?.fingerprintFinanceiro).not.toBe(
      classificarSnapshot(input).beneficiarios.get(1)?.fingerprintFinanceiro,
    );
    expect(sem.beneficiarios.get(1)?.fingerprintFinanceiro).toBe(
      classificarSnapshot({
        ...input,
        pagamentos: [input.pagamentos[0] as PagamentoLegado],
        regraAguardando: { contarNoSaldoDesde: null },
      }).beneficiarios.get(1)?.fingerprintFinanceiro,
    );
  });

  it('a counted payment with inconsistent values is quarantined, never counted', () => {
    const r = classificarSnapshot({
      pagamentos: [aguardando(1, '2026-06-01 10:00:00', { expectedLiquidPayment: 200 })],
      pedidos: [],
      vinculos: [],
    });
    expect(r.pagamentos[0]).toMatchObject({ classe: 'em_revisao', aguardandoContado: false });
    expect(r.pagamentos[0]?.motivos).toContain('valores_inconsistentes');
    expect(r.beneficiarios.get(1)).toMatchObject({
      emRevisao: true,
      saldoOriginalCents: 0,
      aguardandoLiberacaoCents: 0,
    });
  });

  it('an old payment with odd values stays out of review (not counted, nothing to pay)', () => {
    const r = classificarSnapshot({
      pagamentos: [aguardando(1, '2019-06-01 10:00:00', { expectedLiquidPayment: 200 })],
      pedidos: [],
      vinculos: [],
    });
    expect(r.beneficiarios.get(1)).toMatchObject({ emRevisao: false, saldoOriginalCents: 0 });
  });

  it.each([
    'nova',
    'antiga',
  ] as const)('a counted %s payment the legacy already paid in part (amount_paid > 0) → review, never counted', (familia) => {
    const r = classificarSnapshot({
      pagamentos: [aguardando(1, '2026-06-01 10:00:00', { familia, amountPaid: 5000 })],
      pedidos: [],
      vinculos: [],
    });
    expect(r.pagamentos[0]).toMatchObject({ classe: 'em_revisao', aguardandoContado: false });
    expect(r.pagamentos[0]?.motivos).toContain('pago_parcial');
    expect(r.beneficiarios.get(1)).toMatchObject({
      emRevisao: true,
      saldoOriginalCents: 0,
      aguardandoLiberacaoCents: 0,
    });
  });

  it("an old (not counted) payment with amount_paid > 0 keeps today's behavior: shown, no review", () => {
    const r = classificarSnapshot({
      pagamentos: [aguardando(1, '2023-06-01 10:00:00', { amountPaid: 5000 })],
      pedidos: [],
      vinculos: [],
    });
    expect(r.pagamentos[0]).toMatchObject({
      classe: 'aguardando_liberacao',
      aguardandoContado: false,
      motivos: [],
    });
    expect(r.beneficiarios.get(1)).toMatchObject({
      emRevisao: false,
      aguardandoLiberacaoAntigoCents: 9000,
    });
  });

  it('a recent aguardando payment inside a request stays under review (not counted)', () => {
    const r = classificarSnapshot({
      pagamentos: [aguardando(1, '2026-06-01 10:00:00')],
      pedidos: [pedido({ familia: 'nova', id: 1, amount: 9000 })],
      vinculos: [v('nova', 1, 1)],
    });
    expect(r.pagamentos[0]).toMatchObject({ classe: 'em_revisao', aguardandoContado: false });
    expect(r.beneficiarios.get(1)).toMatchObject({ emRevisao: true, aguardandoLiberacaoCents: 0 });
  });
});
