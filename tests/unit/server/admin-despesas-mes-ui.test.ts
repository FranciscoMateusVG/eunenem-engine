import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { DespesasDoMes } from '../../../apps/eunenem-server/pages/components/eunenem/admin/despesas/DespesasDoMes.js';
import { DespesasPorMes } from '../../../apps/eunenem-server/pages/components/eunenem/admin/despesas/DespesasPainel.js';
import type { DespesasMesData } from '../../../apps/eunenem-server/pages/components/eunenem/admin/despesas/types.js';
import {
  mesDespesasFromSearch,
  mesSeguinte,
  searchComMes,
} from '../../../apps/eunenem-server/pages/lib/despesasMes.js';
import {
  agregarDespesas,
  type DiaCobertura,
  type DiaDespesas,
  valoresDoIntervalo,
} from '../../../apps/eunenem-server/pages/lib/despesasPainel.js';
import { gradePainel } from '../../../apps/eunenem-server/pages/lib/receitaPainel.js';

/**
 * aperture-r6725 — "Despesas de <mês>", renderização (sem browser, sem banco).
 *
 * O detalhe mostra cada tarifa (débito em SP, link para o pagamento, valor,
 * status), cada pagamento sem tarifa (pendente/falha/franquia) e cada
 * cobrança manual; subtotais e total são o `resumo` do servidor, com a mesma
 * semântica do painel (incompleto nunca vira R$ 0). As barras de "Por mês"
 * viram botões que selecionam o mês.
 */

const appRequire = createRequire(`${process.cwd()}/apps/eunenem-server/package.json`);
const React = appRequire('react') as typeof import('react');
const { renderToStaticMarkup } = appRequire('react-dom/server') as {
  renderToStaticMarkup: (node: unknown) => string;
};

const P1 = '11111111-aaaa-4000-8000-000000000001';
const P2 = '22222222-bbbb-4000-8000-000000000002';
const P3 = '33333333-cccc-4000-8000-000000000003';
const P4 = '44444444-dddd-4000-8000-000000000004';

const SETEMBRO = { de: '2026-09-01', ate: '2026-10-01' };

function dia(d: string, stripe: number, inter: number, nv = 0, nvCents = 0): DiaDespesas {
  return {
    dia: d,
    stripeCents: stripe,
    interCents: inter,
    naoVinculadas: nv,
    naoVinculadasCents: nvCents,
  };
}

const COBERTURA: DiaCobertura[] = [
  { dia: '2026-09-10', provedor: 'stripe', status: 'confirmed', pagamentos: 1 },
  { dia: '2026-09-20', provedor: 'stripe', status: 'pending', pagamentos: 1 },
  { dia: '2026-09-12', provedor: 'inter', status: 'confirmed', pagamentos: 1 },
  { dia: '2026-09-16', provedor: 'inter', status: 'no_fee', pagamentos: 1 },
];

function detalhe(overrides: Partial<DespesasMesData> = {}): DespesasMesData {
  const resumo = valoresDoIntervalo(
    SETEMBRO,
    [dia('2026-09-10', 412, 0), dia('2026-09-12', 0, 99), dia('2026-09-18', 0, 0, 1, 150)],
    COBERTURA,
    [{ dia: '2026-09-04', manualCents: 12_345, ocorrencias: 1 }],
  );
  return {
    snapshotAt: '2026-12-01T15:00:00.000Z',
    hoje: '2026-12-01',
    mes: '2026-09',
    limites: { primeiroMes: '2026-09', ultimoMes: '2026-12' },
    resumo,
    stripe: {
      tarifas: [
        {
          id: 'e1',
          provedor: 'stripe',
          dia: '2026-09-10',
          ocorridaEm: '2026-09-10T13:05:00.000Z',
          valorCents: 412,
          idPagamento: P1,
          pagamentoDia: '2026-09-10',
        },
      ],
      semTarifa: [
        {
          idPagamento: P2,
          dia: '2026-09-20',
          criadoEm: '2026-09-20T15:00:00.000Z',
          status: 'pending',
        },
      ],
    },
    inter: {
      tarifas: [
        {
          id: 'e2',
          provedor: 'inter',
          dia: '2026-09-12',
          ocorridaEm: '2026-09-12T12:01:00.000Z',
          valorCents: 99,
          idPagamento: P3,
          pagamentoDia: '2026-09-12',
        },
      ],
      semTarifa: [
        {
          idPagamento: P4,
          dia: '2026-09-16',
          criadoEm: '2026-09-16T13:00:00.000Z',
          status: 'no_fee',
        },
      ],
    },
    manuais: [
      {
        despesaId: 'd1',
        nome: 'Servidor',
        categoria: 'infra',
        recorrencia: 'mensal',
        dia: '2026-09-04',
        valorCents: 12_345,
        nota: 'Uso extra',
      },
    ],
    naoVinculadas: [
      {
        id: 'e3',
        provedor: 'inter',
        dia: '2026-09-18',
        ocorridaEm: '2026-09-18T12:00:00.000Z',
        valorCents: 150,
        idPagamento: null,
        pagamentoDia: null,
      },
    ],
    ...overrides,
  };
}

function render(data: DespesasMesData): string {
  return renderToStaticMarkup(React.createElement(DespesasDoMes, { data, onMudarMes: () => {} }));
}

function texto(html: string): string {
  return html
    .replace(/^[^<]*?>/, ' ') // resto da tag de abertura deixado por `trecho`
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;| /g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function trecho(html: string, testId: string, fim = '</section>'): string {
  const inicio = html.indexOf(`data-testid="${testId}"`);
  if (inicio < 0) throw new Error(`sem ${testId}`);
  return html.slice(inicio, html.indexOf(fim, inicio));
}

describe('Despesas do mês — itens, subtotais e total', () => {
  const html = render(detalhe());

  it('título com o mês e navegação ‹ ›', () => {
    const t = texto(html);
    expect(t).toContain('Despesas de Setembro 2026');
    expect(t).toContain('01/09/2026 – 30/09/2026');
    expect(trecho(html, 'despesas-mes-anterior', '</button>')).toContain('disabled=""');
    expect(texto(trecho(html, 'despesas-mes-seguinte', '</button>').replace(/^[^>]*>/, ''))).toBe(
      'outubro ›',
    );
    expect(trecho(html, 'despesas-mes-seguinte', '</button>')).not.toContain('disabled=""');
    expect(html).toContain('data-testid="despesas-mes-atual"');
  });

  it('Stripe: tarifa com débito (SP), link para o pagamento e status; pendente sem valor', () => {
    const s = trecho(html, 'despesas-mes-stripe');
    const t = texto(s);
    expect(t).toContain('10/09/2026, 10:05');
    expect(s).toContain(`href="/admin/pagamento/${P1}"`);
    expect(t).toContain('R$ 4,12');
    expect(t).toContain('confirmada');
    expect(s).toContain(`href="/admin/pagamento/${P2}"`);
    expect(texto(trecho(s, 'despesas-mes-sem-tarifa', '</tr>'))).toBe(
      '20/09/2026 (pagamento) 22222222 — pendente',
    );
    // Incompleto: subtotal observado marcado, nunca "completo".
    expect(texto(trecho(s, 'despesas-mes-stripe-subtotal', '</p>'))).toBe(
      'subtotal R$ 4,12 observados',
    );
    expect(t).toContain('1 confirmada · 1 pendente');
  });

  it('Inter: tarifa confirmada e PIX sem tarifa (franquia) como R$ 0 confirmado', () => {
    const s = trecho(html, 'despesas-mes-inter');
    const t = texto(s);
    expect(t).toContain('R$ 0,99');
    expect(texto(trecho(s, 'despesas-mes-sem-tarifa', '</tr>'))).toContain('sem tarifa – franquia');
    expect(texto(trecho(s, 'despesas-mes-inter-subtotal', '</p>'))).toBe('subtotal R$ 0,99');
  });

  it('manuais: descrição, data, valor e correção', () => {
    const t = texto(trecho(html, 'despesas-mes-manuais'));
    expect(t).toContain(
      '04/09/2026 Servidor infra · recorrente R$ 123,45 valor corrigido: Uso extra',
    );
    expect(t).toContain('subtotal R$ 123,45');
  });

  it('total = resumo do servidor, incompleto marcado; não vinculadas fora do total', () => {
    expect(texto(trecho(html, 'despesas-mes-total', '</div>'))).toBe(
      'Total do mês R$ 128,56 observados · incompleto',
    );
    expect(texto(trecho(html, 'despesas-mes-nao-vinculadas', '</details>'))).toContain(
      'Não vinculadas a pagamento: 1 tarifa · R$ 1,50 (fora do total)',
    );
  });

  it('sem nada observado e com pendência: "— pendente", nunca R$ 0', () => {
    const pendente = detalhe({
      resumo: valoresDoIntervalo(SETEMBRO, [], [COBERTURA[1] as DiaCobertura], []),
      stripe: { tarifas: [], semTarifa: detalhe().stripe.semTarifa },
      inter: { tarifas: [], semTarifa: [] },
      manuais: [],
      naoVinculadas: [],
    });
    const h = render(pendente);
    expect(texto(trecho(h, 'despesas-mes-stripe-subtotal', '</p>'))).toBe('subtotal — pendente');
    expect(texto(trecho(h, 'despesas-mes-total', '</div>'))).toBe('Total do mês — pendente');
    expect(texto(trecho(h, 'despesas-mes-inter'))).toContain('nenhum pagamento com PIX no mês');
    expect(h).not.toContain('despesas-mes-nao-vinculadas');
  });

  it('mês corrente: "em andamento", sem avançar para o futuro', () => {
    const h = render(detalhe({ mes: '2026-12' }));
    expect(texto(h)).toContain('Despesas de Dezembro 2026 (em andamento)');
    expect(trecho(h, 'despesas-mes-seguinte', '</button>')).toContain('disabled=""');
    expect(h).not.toContain('data-testid="despesas-mes-atual"');
  });
});

describe('Por mês — barras selecionáveis', () => {
  const grade = gradePainel('2026-12-01');
  const meses = [...agregarDespesas(grade, [dia('2026-09-10', 412, 0)], []).meses];

  it('cada barra é um botão; o mês selecionado fica marcado', () => {
    const html = renderToStaticMarkup(
      React.createElement(DespesasPorMes, {
        meses,
        selecionado: '2026-09',
        onSelecionar: () => {},
      }),
    );
    expect(html.match(/data-testid="despesas-mes-selecionar"/g)).toHaveLength(12);
    const setembro = trecho(html, 'despesas-mes" data-mes="2026-09-01', '</li>');
    expect(setembro).toContain('data-selecionado="true"');
    expect(setembro).toContain('aria-pressed="true"');
    expect(setembro).toContain('aria-label="Ver despesas de setembro 2026"');
    expect(texto(html)).toContain('clique num mês para ver o detalhe');
  });

  it('sem onSelecionar, as barras continuam estáticas', () => {
    const html = renderToStaticMarkup(React.createElement(DespesasPorMes, { meses }));
    expect(html).not.toContain('despesas-mes-selecionar');
  });
});

describe('mês na URL (?mes=YYYY-MM)', () => {
  const now = new Date('2026-12-01T15:00:00.000Z');
  it('lê o mês válido; futuro ou inválido cai no mês corrente', () => {
    expect(mesDespesasFromSearch('?mes=2026-09', now)).toBe('2026-09');
    expect(mesDespesasFromSearch('?mes=2027-01', now)).toBe('2026-12');
    expect(mesDespesasFromSearch('?mes=lixo', now)).toBe('2026-12');
    expect(mesDespesasFromSearch('', now)).toBe('2026-12');
  });
  it('mês seguinte vira o ano; a URL mantém outros parâmetros', () => {
    expect(mesSeguinte('2026-12')).toBe('2027-01');
    expect(mesSeguinte('2026-09')).toBe('2026-10');
    expect(searchComMes('?x=1&mes=2026-01', '2026-09')).toBe('?x=1&mes=2026-09');
  });
});
