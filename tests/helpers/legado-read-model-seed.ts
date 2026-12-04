/**
 * Builds a synthetic `LeituraLegado` (what the importer reads from MySQL) so
 * admin suites can seed the Resgates 1.0 read model through the real write
 * path (`gravarSnapshotLegado`) without a MySQL container. Synthetic only.
 */
import type {
  PagamentoLegado,
  PedidoLegado,
  VinculoLegado,
} from '../../apps/eunenem-server/server/legado-resgates/classificar.js';
import type {
  ContaBancariaLegado,
  LeituraLegado,
  PerfilLegado,
} from '../../apps/eunenem-server/server/legado-resgates/importar.js';

export function pagamentoSintetico(
  over: Partial<PagamentoLegado> & Pick<PagamentoLegado, 'familia' | 'id' | 'profileId'>,
): PagamentoLegado {
  return {
    paymentStatus: 4,
    paymentType: 'pix',
    price: 100,
    eunenemFee: 10,
    creditCardFixedFee: null,
    creditCardVariableFee: null,
    expectedLiquidPayment: 90,
    amountPaid: -1,
    gatewayFixedFee: -1,
    gatewayVariableFee: -1,
    stripeOrderId: null,
    criadoEm: '2025-03-10 14:30:00',
    ...over,
  };
}

export function pedidoSintetico(
  over: Partial<PedidoLegado> & Pick<PedidoLegado, 'familia' | 'id' | 'profileId' | 'amount'>,
): PedidoLegado {
  return {
    fee: 367,
    status: 'confirmed',
    platform: 'none',
    criadoEm: '2025-03-11 09:00:00',
    modificadoEm: '2025-03-11 09:00:00',
    ...over,
  };
}

export function perfilSintetico(
  id: number,
  nome: string,
  email: string | null = null,
): PerfilLegado {
  return {
    id,
    name: nome,
    parent_name: 'Responsável',
    parent_last_name: nome.split(' ').at(-1) ?? null,
    email,
  };
}

export function contaSintetica(profileId: number): ContaBancariaLegado {
  return {
    profile_id: profileId,
    bank_code: 77,
    agencia: '0001',
    agencia_dv: null,
    conta: `12${profileId}`,
    conta_dv: '9',
    tipo: 'conta_corrente',
    titular: `Titular ${profileId}`,
    documento: `000000000${String(profileId % 100).padStart(2, '0')}`,
  };
}

export function leituraSintetica(input: {
  pagamentos: PagamentoLegado[];
  pedidos?: PedidoLegado[];
  /** Both families: antiga = withdraw_request_items rows, nova = withdraw_id. */
  vinculos?: VinculoLegado[];
  perfis: PerfilLegado[];
  contas: ContaBancariaLegado[];
}): LeituraLegado {
  const pedidos = input.pedidos ?? [];
  const vinculos = input.vinculos ?? [];
  const nova = input.pagamentos.filter((p) => p.familia === 'nova');
  const antiga = input.pagamentos.filter((p) => p.familia === 'antiga');
  const sum = <T>(xs: T[], f: (x: T) => number) => xs.reduce((a, x) => a + f(x), 0);
  const pedidosDe = (f: 'antiga' | 'nova') => pedidos.filter((p) => p.familia === f);
  return {
    pagamentos: input.pagamentos,
    pedidos,
    vinculos,
    perfis: input.perfis,
    contas: input.contas,
    tabelas: {
      wishlist_payments: antiga.length,
      new_wishlist_payments: nova.length,
      withdraw_requests: pedidosDe('antiga').length,
      new_withdraw_requests: pedidosDe('nova').length,
      withdraw_request_items: vinculos.filter((v) => v.familia === 'antiga').length,
    },
    somasOrigem: {
      antiga_amount: sum(pedidosDe('antiga'), (p) => p.amount),
      antiga_fee: sum(pedidosDe('antiga'), (p) => p.fee),
      nova_amount: sum(pedidosDe('nova'), (p) => p.amount),
      nova_fee: sum(pedidosDe('nova'), (p) => p.fee),
      antiga_amount_paid: sum(antiga, (p) => p.amountPaid),
      nova_amount_paid: sum(nova, (p) => p.amountPaid),
    },
  };
}
