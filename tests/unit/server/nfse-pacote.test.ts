import { describe, expect, it } from 'vitest';
import {
  montarPacote,
  montarStatusCsv,
  type NotaDoPacote,
} from '../../../apps/eunenem-server/server/nfse/pacote.js';
import { lerZip } from '../../helpers/zip-leitura.js';

/**
 * aperture-a070i — "Baixar todas": status.csv e ZIP (puro). O CSV abre direto
 * no Excel pt-BR: identificadores numéricos longos (CPF com zero à esquerda,
 * chave de 50 dígitos) não podem virar número; texto livre não pode virar
 * fórmula nem quebrar a linha.
 */

function nota(overrides: Partial<NotaDoPacote> = {}): NotaDoPacote {
  return {
    tomadorNome: 'Ana Titular',
    tomadorCpf: '01234567890',
    valorCents: 123456,
    serie: '00001',
    nDps: '7',
    status: 'autorizada',
    numeroNfse: '000000000000042',
    chaveAcesso: `0${'3'.repeat(49)}`,
    erros: null,
    nfseXml: '<NFSe/>',
    cancelamentoXml: null,
    ...overrides,
  };
}

const linhas = (csv: string) => csv.replace(/^\uFEFF/, '').split('\r\n');

/**
 * Leitor RFC 4180 estrito (separador ";"): aspas só dentro de campo entre
 * aspas e dobradas; aspas soltas num campo sem aspas são erro — como em
 * leitores CSV padrão.
 */
function lerCsv(csv: string): string[][] {
  const texto = csv.replace(/^\uFEFF/, '');
  const registros: string[][] = [];
  let registro: string[] = [];
  let i = 0;
  while (i < texto.length) {
    let valor = '';
    if (texto[i] === '"') {
      i += 1;
      for (;;) {
        if (i >= texto.length) throw new Error('aspas sem fechamento');
        if (texto[i] === '"') {
          if (texto[i + 1] === '"') {
            valor += '"';
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        valor += texto[i];
        i += 1;
      }
    } else {
      while (i < texto.length && texto[i] !== ';' && texto[i] !== '\r') {
        if (texto[i] === '"') throw new Error(`aspas em campo sem aspas (posição ${i})`);
        valor += texto[i];
        i += 1;
      }
    }
    registro.push(valor);
    if (texto[i] === ';') {
      i += 1;
    } else if (texto.startsWith('\r\n', i)) {
      registros.push(registro);
      registro = [];
      i += 2;
    } else if (i < texto.length) {
      throw new Error(`lixo depois do campo (posição ${i})`);
    }
  }
  return registros;
}

describe('montarStatusCsv', () => {
  it('passa num leitor CSV estrito; CPF, DPS, número e chave são o literal de texto ="…" (zero à esquerda, chave de 50 dígitos)', () => {
    const [cabecalho, linha] = lerCsv(montarStatusCsv([nota()]));
    expect(cabecalho).toEqual([
      'tomador',
      'cpf',
      'valor',
      'dps',
      'status',
      'numero_nfse',
      'chave_acesso',
      'erro',
    ]);
    expect(linha).toEqual([
      'Ana Titular',
      '="01234567890"',
      '1234,56',
      '="00001/7"',
      'autorizada',
      '="000000000000042"',
      `="0${'3'.repeat(49)}"`,
      '',
    ]);
  });

  it('texto livre que começa com = + - @ não vira fórmula; ";", aspas e quebra de linha seguem o CSV', () => {
    const csv = montarStatusCsv([
      nota({
        tomadorNome: '=HYPERLINK("http://x")',
        status: 'rejeitada',
        numeroNfse: null,
        chaveAcesso: null,
        erros: [
          { codigo: 'E0234', descricao: 'endereço;\r\nobrigatório', complemento: '-1' },
          { codigo: 'E0322', descricao: 'NBS', complemento: null },
        ],
      }),
    ]);
    expect(linhas(csv)).toHaveLength(3);
    const [, linha] = lerCsv(csv);
    expect(linha).toEqual([
      '\'=HYPERLINK("http://x")',
      '="01234567890"',
      '1234,56',
      '="00001/7"',
      'rejeitada',
      '',
      '',
      'E0234 endereço; obrigatório (-1) | E0322 NBS',
    ]);
  });

  it('identificador fora do padrão numérico NÃO é embrulhado em fórmula', () => {
    const [, linha] = lerCsv(montarStatusCsv([nota({ tomadorCpf: '=1+1' })]));
    expect(linha?.[1]).toBe("'=1+1");
  });
});

describe('montarPacote', () => {
  it('NFS-e autorizada, cancelada (com o XML do evento) e recusada; status.csv sempre', () => {
    const zip = montarPacote({
      quando: new Date('2026-12-02T15:00:00Z'),
      notas: [
        nota(),
        nota({
          nDps: '8',
          numeroNfse: '43',
          status: 'cancelada',
          nfseXml: '<NFSe n="43"/>',
          cancelamentoXml: '<evento/>',
        }),
        nota({
          nDps: '9',
          numeroNfse: null,
          chaveAcesso: null,
          status: 'rejeitada',
          nfseXml: null,
        }),
      ],
    });
    const arquivos = lerZip(zip);
    expect([...arquivos.keys()]).toEqual([
      'nfse/NFSe-000000000000042-DPS-00001-7.xml',
      'nfse/NFSe-43-DPS-00001-8.xml',
      'cancelamento/NFSe-43-DPS-00001-8-cancelamento.xml',
      'status.csv',
    ]);
    expect(arquivos.get('cancelamento/NFSe-43-DPS-00001-8-cancelamento.xml')?.toString()).toBe(
      '<evento/>',
    );
    expect(linhas(arquivos.get('status.csv')?.toString('utf8') ?? '')).toHaveLength(5);
  });
});
