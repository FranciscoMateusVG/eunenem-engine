import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import {
  PagamentoCard,
  type PagamentoDTO,
  valorPagoDaLinha,
} from '../../../apps/eunenem-server/pages/components/eunenem/admin/PagamentosList.js';
import { trpc } from '../../../apps/eunenem-server/pages/lib/trpc.js';

const appRequire = createRequire(
  new URL('../../../apps/eunenem-server/package.json', import.meta.url),
);
const { createElement } = appRequire('react');
const { renderToStaticMarkup } = appRequire('react-dom/server');
const { QueryClient, QueryClientProvider } = appRequire('@tanstack/react-query');

const PAGAMENTO = {
  id: '11111111-1111-4111-8111-111111111111',
  status: 'aprovado',
  criadoEm: '2026-11-20T12:00:00.000Z',
  atualizadoEm: '2026-11-20T12:00:00.000Z',
  intencao: {
    id: '22222222-2222-4222-8222-222222222222',
    idCampanha: '33333333-3333-4333-8333-333333333333',
    amountCents: 10_500,
    metodo: 'credit_card',
    externalRef: null,
    criadaEm: '2026-11-20T12:00:00.000Z',
    items: [
      {
        id: 'item-1',
        tipo: 'contribuicao',
        idContribuicao: '44444444-4444-4444-8444-444444444444',
        contribuicaoNome: 'Berço',
        quantidade: 1,
        lineContributionAmountCents: 10_000,
        lineFeeAmountCents: 300,
        lineReceiverAmountCents: 10_000,
      },
      { id: 'item-2', tipo: 'passthrough_surcharge', amountCents: 500 },
    ],
    composicaoValoresAggregate: {
      idCampanha: '33333333-3333-4333-8333-333333333333',
      totalContributionCents: 10_000,
      totalFeeCents: 300,
      totalSurchargeCents: 500,
      totalReceiverCents: 10_000,
      totalPaidCents: 10_500,
      responsavelTaxa: 'contribuinte',
    },
    contribuinte: null,
  },
  lancamentos: [
    {
      id: 'l-1',
      tipo: 'credito_saldo_recebedor',
      amountCents: 9_700,
      transferidoEm: null,
      canceladoEm: null,
    },
    {
      id: 'l-2',
      tipo: 'credito_receita_plataforma',
      amountCents: 300,
      transferidoEm: null,
      canceladoEm: null,
    },
    {
      id: 'l-3',
      tipo: 'credito_passthrough_surcharge',
      amountCents: 500,
      transferidoEm: null,
      canceladoEm: null,
    },
  ],
  availableOn: null,
  liberacao: 'disponivel',
} as unknown as PagamentoDTO;

function renderCard(): string {
  const queryClient = new QueryClient();
  const client = trpc.createClient({ links: [] });
  return renderToStaticMarkup(
    createElement(
      trpc.Provider,
      { client, queryClient },
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(PagamentoCard, { pagamento: PAGAMENTO }),
      ),
    ),
  );
}

describe('admin pagamento detail card (aperture-aaih2)', () => {
  it('does not render the financeiro · livro do pagamento block', () => {
    const html = renderCard().toLowerCase();

    expect(html).not.toContain('livro do pagamento');
    expect(html).not.toContain('saldo do recebedor');
    expect(html).not.toContain('receita da plataforma');
    expect(html).not.toContain('repasse stripe');
  });

  it('keeps composição agregada, estorno and the JSON toggle', () => {
    const html = renderCard().toLowerCase();

    expect(html).toContain('composição agregada');
    expect(html).toContain('estornar pagamento');
    expect(html).toContain('expandir json');
  });

  it('shows PAGO = contribuição + taxa on the item row when the contribuinte pays the fee', () => {
    const html = renderCard();
    const itens = html.slice(
      html.indexOf('itens do carrinho'),
      html.indexOf('composição agregada'),
    );

    // contribuição 100,00 + taxa 3,00 → pago 103,00; recebedor keeps 100,00.
    expect(itens).toMatch(/103,00<\/span><span[^>]*>pago</);
    expect(itens).toMatch(/3,00<\/span><span[^>]*>taxa</);
    expect(itens).toMatch(/100,00<\/span><span[^>]*>recebedor</);
    // The old CONTRIBUIÇÃO amount column is gone (value-column labels are 9px).
    expect(itens).not.toMatch(/text-\[9px\][^>]*>contribuição</);
  });

  it('PAGO is the contribuição alone when the recebedor pays the fee', () => {
    const line = { lineContributionAmountCents: 10_000, lineFeeAmountCents: 300 };
    expect(valorPagoDaLinha(line, 'contribuinte')).toBe(10_300);
    expect(valorPagoDaLinha(line, 'recebedor')).toBe(10_000);
  });
});
