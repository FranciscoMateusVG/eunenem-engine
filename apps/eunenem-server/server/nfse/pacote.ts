import { deflateRawSync } from 'node:zlib';

/**
 * "Baixar todas" (aperture-a070i): um ZIP com o XML de cada NFS-e emitida e
 * um `status.csv` com a situação de todas as notas da competência. Módulo
 * puro, sem I/O — quem lê o banco é `pacoteDaCompetencia` (emissao.ts).
 *
 * O ZIP é escrito aqui (formato PKZIP, deflate do node:zlib) para não trazer
 * dependência nova por um arquivo de poucas entradas.
 */

export interface NotaDoPacote {
  readonly tomadorNome: string;
  readonly tomadorCpf: string;
  readonly valorCents: number;
  readonly serie: string;
  readonly nDps: string;
  readonly status: string;
  readonly numeroNfse: string | null;
  readonly chaveAcesso: string | null;
  readonly erros: readonly { readonly codigo: string; readonly descricao: string; readonly complemento: string | null }[] | null;
  readonly nfseXml: string | null;
  readonly cancelamentoXml: string | null;
}

const CABECALHO = ['tomador', 'cpf', 'valor', 'dps', 'status', 'numero_nfse', 'chave_acesso', 'erro'];

/** Centavos → "1234,56" (planilha pt-BR, sem separador de milhar). */
function valorCsv(cents: number): string {
  return `${Math.trunc(cents / 100)},${String(Math.abs(cents % 100)).padStart(2, '0')}`;
}

/**
 * Campo CSV (separador ";"). Texto livre (nome, erro): quebras de linha viram
 * espaço e o que começa com = + - @ ganha um apóstrofo para a planilha não
 * executar como fórmula.
 */
function campo(valor: string, livre = false): string {
  const linha = livre ? valor.replace(/\s*[\r\n]+\s*/g, ' ') : valor;
  const seguro = livre && /^[=+\-@\t\r]/.test(linha) ? `'${linha}` : linha;
  return /[;"\r\n]/.test(seguro) ? `"${seguro.replaceAll('"', '""')}"` : seguro;
}

/**
 * Identificador numérico (CPF, DPS, número, chave de 50 dígitos) como TEXTO
 * literal `="…"`: o Excel tira zero à esquerda e arredonda depois de 15
 * dígitos. Só dígitos e "/" entram no literal — nada executável; fora desse
 * padrão vira texto livre comum.
 */
function identificador(valor: string | null): string {
  if (valor === null || valor === '') return '';
  // Passa pelo quoting do CSV: o leitor desfaz para ="…" e o Excel o lê como texto.
  return /^[0-9/]+$/.test(valor) ? campo(`="${valor}"`) : campo(valor, true);
}

/** CSV com BOM UTF-8 (o Excel pt-BR abre acentos e ";" direto). */
export function montarStatusCsv(notas: readonly NotaDoPacote[]): string {
  const linhas = notas.map((n) =>
    [
      campo(n.tomadorNome, true),
      identificador(n.tomadorCpf),
      valorCsv(n.valorCents),
      identificador(`${n.serie}/${n.nDps}`),
      campo(n.status),
      identificador(n.numeroNfse),
      identificador(n.chaveAcesso),
      campo((n.erros ?? []).map((e) => `${e.codigo} ${e.descricao}${e.complemento ? ` (${e.complemento})` : ''}`).join(' | '), true),
    ].join(';'),
  );
  return `﻿${[CABECALHO.join(';'), ...linhas, ''].join('\r\n')}`;
}

export function montarPacote(input: { readonly notas: readonly NotaDoPacote[]; readonly quando: Date }): Buffer {
  const arquivos: { nome: string; dados: Buffer }[] = [];
  for (const n of input.notas) {
    const base = `NFSe-${n.numeroNfse ?? 'sem-numero'}-DPS-${n.serie}-${n.nDps}`;
    if (n.nfseXml !== null) arquivos.push({ nome: `nfse/${base}.xml`, dados: Buffer.from(n.nfseXml, 'utf8') });
    if (n.cancelamentoXml !== null) arquivos.push({ nome: `cancelamento/${base}-cancelamento.xml`, dados: Buffer.from(n.cancelamentoXml, 'utf8') });
  }
  arquivos.push({ nome: 'status.csv', dados: Buffer.from(montarStatusCsv(input.notas), 'utf8') });
  return escreverZip(arquivos, input.quando);
}

// ────────────────────────────────────────────────────────────────────
//  ZIP (PKZIP 2.0: deflate, sem ZIP64 — poucos arquivos pequenos)
// ────────────────────────────────────────────────────────────────────

const TABELA_CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(dados: Buffer): number {
  let c = 0xffffffff;
  for (const byte of dados) c = (TABELA_CRC[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Data/hora no formato MS-DOS (horário de São Paulo, resolução de 2 s). */
function dataDos(quando: Date): { hora: number; data: number } {
  const partes = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(quando);
  const n = (tipo: Intl.DateTimeFormatPartTypes) => Number(partes.find((p) => p.type === tipo)?.value ?? 0);
  return {
    hora: (n('hour') << 11) | (n('minute') << 5) | Math.floor(n('second') / 2),
    data: ((n('year') - 1980) << 9) | (n('month') << 5) | n('day'),
  };
}

function escreverZip(arquivos: readonly { nome: string; dados: Buffer }[], quando: Date): Buffer {
  const { hora, data } = dataDos(quando);
  const locais: Buffer[] = [];
  const central: Buffer[] = [];
  let deslocamento = 0;
  for (const a of arquivos) {
    const nome = Buffer.from(a.nome, 'utf8');
    const comprimido = deflateRawSync(a.dados);
    const crc = crc32(a.dados);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // versão necessária
    local.writeUInt16LE(0x0800, 6); // nome em UTF-8
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(hora, 10);
    local.writeUInt16LE(data, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comprimido.length, 18);
    local.writeUInt32LE(a.dados.length, 22);
    local.writeUInt16LE(nome.length, 26);
    local.writeUInt16LE(0, 28);
    locais.push(local, nome, comprimido);

    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4); // versão que criou
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt16LE(8, 10);
    dir.writeUInt16LE(hora, 12);
    dir.writeUInt16LE(data, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(comprimido.length, 20);
    dir.writeUInt32LE(a.dados.length, 24);
    dir.writeUInt16LE(nome.length, 28);
    dir.writeUInt32LE(deslocamento, 42);
    central.push(dir, nome);
    deslocamento += local.length + nome.length + comprimido.length;
  }
  const tamanhoCentral = central.reduce((s, b) => s + b.length, 0);
  const fim = Buffer.alloc(22);
  fim.writeUInt32LE(0x06054b50, 0);
  fim.writeUInt16LE(arquivos.length, 8);
  fim.writeUInt16LE(arquivos.length, 10);
  fim.writeUInt32LE(tamanhoCentral, 12);
  fim.writeUInt32LE(deslocamento, 16);
  return Buffer.concat([...locais, ...central, fim]);
}
