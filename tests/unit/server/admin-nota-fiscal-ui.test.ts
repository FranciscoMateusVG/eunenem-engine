import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { SeletorDeMes } from '../../../apps/eunenem-server/pages/AdminNotaFiscalPage.js';
import {
  NotaFiscalPainel,
  type NotaFiscalPrevia,
} from '../../../apps/eunenem-server/pages/components/eunenem/admin/nota-fiscal/NotaFiscalPainel.js';
import { PagamentosTabs } from '../../../apps/eunenem-server/pages/components/eunenem/admin/PagamentosTabs.js';
import {
  mesAnterior,
  mesFromSearch,
  mesPadrao,
} from '../../../apps/eunenem-server/pages/lib/notaFiscalMes.js';

/**
 * aperture-dh1k7 — página da prévia da NFS-e, renderização (sem browser,
 * sem banco). Prova o que a tela DIZ: é prévia, não tem botão de emitir,
 * marca "a confirmar", diz quando o XML não está assinado e mostra o XML.
 */

const appRequire = createRequire(`${process.cwd()}/apps/eunenem-server/package.json`);
const React = appRequire('react') as typeof import('react');
const { renderToStaticMarkup } = appRequire('react-dom/server') as {
  renderToStaticMarkup: (node: unknown) => string;
};

const XML =
  '<?xml version="1.0" encoding="UTF-8"?><DPS xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.01"><infDPS Id="DPS261160621122233300018199999020260999999999"><vServ>1234.56</vServ></infDPS></DPS>';

function previa(overrides: Partial<NotaFiscalPrevia> = {}): NotaFiscalPrevia {
  const result = {
    titularConsultadoEm: '2026-10-28T15:00:00Z',
    pendencias: [],
    notas: [],
    mes: '2026-09',
    rotulo: 'setembro/2026',
    situacao: 'fechado',
    periodo: { de: '2026-09-01', ate: '2026-10-01' },
    timezone: 'America/Sao_Paulo',
    snapshotAt: '2026-10-05T17:30:00.000Z',
    valor: {
      taxasRegistradasCents: 150000,
      cancelamentosCents: 26544,
      resultadoDeTaxasCents: 123456,
      lancamentosRegistrados: 40,
      lancamentosCancelados: 3,
      pagamentosComTaxa: 39,
    },
    porMeioProvedor: [
      {
        metodo: 'pix',
        provedor: 'inter',
        taxasRegistradasCents: 150000,
        cancelamentosCents: 26544,
        resultadoDeTaxasCents: 123456,
      },
    ],
    adicionalCartao: { registradoCents: 0, canceladoCents: 0 },
    inconsistencias: {
      estornadoSemCancelamento: { count: 0, cents: 0 },
      canceladoSemEstorno: { count: 0, cents: 0 },
    },
    configuracao: { problemas: [] },
    exigencias: { ibscbsDeclarado: false, cnbsDefinido: false },
    avisos: ['xml_nao_assinado'],
    dps: {
      status: 'gerada',
      idDps: 'DPS261160621122233300018199999020260999999999',
      valorServico: '1234.56',
      campos: [
        {
          grupo: 'Serviço',
          tag: 'cTribNac',
          rotulo: 'Código de tributação nacional',
          valor: '100202',
          origem: 'default',
          aConfirmar: true,
          nota: 'LC 116 item 10.02',
        },
        {
          grupo: 'Valores e tributação',
          tag: 'vServ',
          rotulo: 'Valor do serviço (R$)',
          valor: '1234.56',
          origem: 'ledger',
          aConfirmar: false,
          nota: null,
        },
      ],
      xml: XML,
      assinatura: { status: 'nao_assinada', motivo: 'sem_certificado' },
    },
    ...overrides,
  } as NotaFiscalPrevia;
  return {
    ...result,
    notas: overrides.notas ?? [
      {
        cpf: '52998224725',
        nome: 'Titular sintético',
        resultadoCents: result.valor.resultadoDeTaxasCents,
        houveTroca: false,
        temEndereco: false,
        dps: result.dps,
      },
    ],
  };
}

function texto(html: string): string {
  return html.replace(/ /g, ' ').replace(/&nbsp;/g, ' ');
}

function render(data: NotaFiscalPrevia): string {
  return texto(renderToStaticMarkup(React.createElement(NotaFiscalPainel, { data })));
}

describe('NotaFiscalPainel', () => {
  it('mostra o valor do mês e o detalhamento', () => {
    const html = render(previa());
    expect(html).toContain('Base fiscal das notas de setembro/2026');
    expect(html).toContain('R$ 1.234,56');
    expect(html).toContain('R$ 1.500,00');
    expect(html).toContain('R$ 265,44');
    expect(html).toContain('40 lançamentos');
  });

  it('marca "a confirmar" só nos campos não confirmados', () => {
    const html = render(previa());
    expect(html).toMatch(/data-campo="cTribNac"[\s\S]*?a confirmar[\s\S]*?<\/tr>/);
    expect(html).not.toMatch(/data-campo="vServ"(?:(?!<\/tr>)[\s\S])*a confirmar/);
    expect(html).toContain('1 campo(s) a confirmar');
  });

  it('XML aparece escapado, com copiar e baixar; sem assinatura diz que NÃO está assinado', () => {
    const html = render(previa());
    expect(html).toContain('&lt;vServ&gt;1234.56&lt;/vServ&gt;');
    expect(html).toContain('Copiar XML');
    expect(html).toContain('Baixar XML');
    expect(html).toContain('XML da DPS (NÃO assinado)');
    expect(html).toContain('não assinada');
    expect(html).toContain('Nenhum certificado configurado');
  });

  it('não tem nenhum controle de emitir/enviar/cancelar', () => {
    const html = render(previa()).toLowerCase();
    const botoes = html.match(/<button[^>]*>[^<]*<\/button>/g) ?? [];
    expect(botoes).toHaveLength(2);
    for (const botao of botoes) expect(botao).toMatch(/copiar xml|baixar xml/);
    expect(html).not.toMatch(/emitir|transmitir/);
  });

  it('assinada: mostra CNPJ e validade do certificado', () => {
    const base = previa();
    if (base.dps.status !== 'gerada') throw new Error('fixture');
    const html = render(
      previa({
        avisos: [],
        dps: {
          ...base.dps,
          assinatura: {
            status: 'assinada',
            certificadoCnpj: '11222333000181',
            certificadoConfereComPrestador: true,
            certificadoValidoAte: '2027-01-01T03:00:00.000Z',
          },
        },
      }),
    );
    expect(html).toContain('XML da DPS (assinado)');
    expect(html).toContain('do CNPJ 11222333000181');
  });

  it('sem valor: explica que não há DPS e não mostra XML', () => {
    const html = render(
      previa({
        valor: { ...previa().valor, resultadoDeTaxasCents: -100 },
        avisos: ['resultado_nao_positivo'],
        dps: { status: 'sem_valor' },
      }),
    );
    expect(html).toContain('Sem DPS: o resultado de taxas do mês não é positivo');
    expect(html).toContain('-R$ 1,00');
    expect(html).not.toContain('data-testid="nf-xml"');
  });

  it('config incompleta: lista as variáveis que faltam', () => {
    const html = render(
      previa({
        avisos: ['config_com_problemas'],
        configuracao: { problemas: [{ variavel: 'NFSE_PRESTADOR_CNPJ', motivo: 'ausente' }] },
        dps: { status: 'config_incompleta', faltando: ['NFSE_PRESTADOR_CNPJ'] },
      }),
    );
    expect(html).toContain('Sem DPS: configuração fiscal incompleta ou incompatível.');
    expect(html).toContain('<code class="font-mono">NFSE_PRESTADOR_CNPJ</code>');
  });

  it('mês em andamento ganha aviso', () => {
    const html = render(previa({ situacao: 'em_andamento', avisos: ['mes_em_andamento'] }));
    expect(html).toContain('data-aviso="mes_em_andamento"');
    expect(html).toContain('O mês ainda não terminou');
  });
});

describe('SeletorDeMes e aba', () => {
  it('input de mês rotulado com máximo no mês corrente de SP', () => {
    const html = renderToStaticMarkup(
      React.createElement(SeletorDeMes, {
        mes: '2026-09',
        onAplicar: () => undefined,
        now: () => new Date('2026-10-05T17:30:00Z'),
      }),
    );
    expect(html).toMatch(/<label for="[^"]+-mes"[^>]*>Mês de competência<\/label>/);
    expect(html).toContain('type="month"');
    expect(html).toContain('value="2026-09"');
    expect(html).toContain('max="2026-10"');
  });

  it('aba Nota fiscal na navegação de Pagamentos', () => {
    const html = renderToStaticMarkup(
      React.createElement(PagamentosTabs, { active: 'nota-fiscal' }),
    );
    expect(html).toMatch(
      /<a href="\/admin\/pagamentos\/nota-fiscal" aria-current="page"[^>]*>Nota fiscal \(prévia\)<\/a>/,
    );
    expect(html).toMatch(/<a href="\/admin\/pagamentos\/receita"(?![^>]*aria-current)/);
  });
});

describe('notaFiscalMes', () => {
  const now = new Date('2026-10-05T17:30:00Z');

  it('default é o mês anterior em SP (inclusive na virada do ano)', () => {
    expect(mesPadrao(now)).toBe('2026-09');
    expect(mesAnterior('2027-01')).toBe('2026-12');
    expect(mesPadrao(new Date('2027-01-01T02:00:00Z'))).toBe('2026-11');
  });

  it('?mes= válido e não futuro é respeitado; o resto cai no default', () => {
    expect(mesFromSearch('?mes=2026-03', now)).toBe('2026-03');
    expect(mesFromSearch('?mes=2026-10', now)).toBe('2026-10');
    expect(mesFromSearch('?mes=2026-11', now)).toBe('2026-09');
    expect(mesFromSearch('?mes=2026-13', now)).toBe('2026-09');
    expect(mesFromSearch('', now)).toBe('2026-09');
  });
});

it('besta: mostra titular atual/data, pendência e base sem adicional', () => {
  const html = render(
    previa({
      notas: [],
      pendencias: [
        { campanhaId: 'campanha-fixture', motivo: 'cpf_ausente_ou_invalido', resultadoCents: 100 },
      ],
    }),
  );
  expect(html).toContain('Recebedor mais recente da campanha');
  expect(html).toContain('Pendências para revisão manual');
  expect(html).toContain('Nenhuma DPS gerada');
  expect(html).not.toContain('Copiar XML');
  expect(html).not.toContain('Mesmo número da tela Receita');
  expect(html).toContain('Não inclui o adicional do cartão');
});

it('besta: concilia notas, pendências e líquidos não positivos sem esconder recebedores', () => {
  const html = render(
    previa({
      notas: [
        {
          cpf: '52998224725',
          nome: 'Titular sem saldo',
          resultadoCents: -100,
          houveTroca: false,
          dps: { status: 'sem_valor' },
        },
      ],
      pendencias: [
        { campanhaId: 'sintetica', motivo: 'possivel_troca_no_mes', resultadoCents: 200 },
      ],
    }),
  );
  expect(html).toContain('Conciliação da base fiscal');
  expect(html).toContain('Líquidos não positivos');
  expect(html).toContain('Titular sem saldo');
  expect(html).toContain('Possível troca de titular desde o início da competência');
  expect(html).not.toContain('possivel_troca_no_mes');
  expect(html).toContain('Diferença');
  const texto = html.replace(/<[^>]+>/g, '').replace(/(?:&nbsp;|\s)+/g, ' ');
  expect(texto).toContain(
    'DPS geradas: R$ 0,00 · Pendências: R$ 2,00 · Líquidos não positivos: -R$ 1,00',
  );
  expect(texto).toContain(
    'Total conciliado: R$ 1,00 · Base fiscal: R$ 1.234,56 · Diferença: R$ 1.233,56',
  );
});

it('2w3pg: DPS com troca exibe rastreio do recebedor mais recente', () => {
  const base = previa();
  const html = render({ ...base, notas: base.notas.map((n) => ({ ...n, houveTroca: true })) });
  expect(html).toContain('Recebedor mais recente da campanha (houve troca)');
  expect(
    render({ ...base, notas: base.notas.map((n) => ({ ...n, houveTroca: false })) }),
  ).not.toContain('(houve troca)');
});

describe('NotaFiscalPainel — resumo compacto + "ver detalhes" (aperture-a070i)', () => {
  const gerada = previa().dps;
  const nota = (cpf: string, cents: number, temEndereco: boolean) => ({
    cpf,
    nome: `T ${cpf}`,
    resultadoCents: cents,
    houveTroca: false,
    temEndereco,
    dps: gerada,
  });
  const tres = (exigencias: NotaFiscalPrevia['exigencias']) =>
    previa({
      exigencias,
      notas: [
        nota('52998224725', 1000, true),
        nota('11144477735', 500, false),
        nota('39053344705', 250, false),
      ],
      pendencias: [{ campanhaId: 'c9', motivo: 'cpf_ausente_ou_invalido', resultadoCents: 300 }],
    });
  const item = (html: string, chave: string) =>
    new RegExp(`data-resumo="${chave}"[^>]*>([\\s\\S]*?)</li>`).exec(html)?.[1] ?? '';

  it('resumo: quantas notas, total, quantas sem endereço (IBS/CBS declarado) e pendências', () => {
    const html = render(tres({ ibscbsDeclarado: true, cnbsDefinido: true }));
    expect(item(html, 'notas')).toContain('3');
    expect(item(html, 'notas')).toContain('R$ 17,50');
    expect(item(html, 'sem_endereco')).toContain('2');
    expect(item(html, 'prontas')).toContain('1');
    expect(item(html, 'pendencias')).toContain('1');
    expect(html).not.toContain('data-resumo="sem_nbs"');
  });

  it('sem NFSE_CNBS com IBS/CBS declarado: avisa que TODAS ficam bloqueadas', () => {
    const html = render(tres({ ibscbsDeclarado: true, cnbsDefinido: false }));
    expect(item(html, 'sem_nbs')).toContain('NFSE_CNBS');
    expect(item(html, 'prontas')).toContain('0');
  });

  it('IBS/CBS omitido: endereço não bloqueia', () => {
    const html = render(tres({ ibscbsDeclarado: false, cnbsDefinido: false }));
    expect(html).not.toContain('data-resumo="sem_endereco"');
    expect(html).not.toContain('data-resumo="sem_nbs"');
    expect(item(html, 'prontas')).toContain('3');
  });

  it('os blocos por tomador ficam atrás de UM "ver detalhes" fechado', () => {
    const html = render(tres({ ibscbsDeclarado: true, cnbsDefinido: true }));
    const detalhes = html.match(/<details[^>]*data-testid="nf-detalhes"[^>]*>/g) ?? [];
    expect(detalhes).toHaveLength(1);
    expect(detalhes[0]).not.toMatch(/\sopen/);
    const dentro = html.slice(html.indexOf('data-testid="nf-detalhes"'));
    expect(dentro).toContain('Tomador: T 52998224725');
    expect(html.slice(0, html.indexOf('data-testid="nf-detalhes"'))).not.toContain('Tomador:');
    expect(html).toMatch(/<summary[^>]*>Ver detalhes \(3 tomadores\)<\/summary>/);
  });
});
