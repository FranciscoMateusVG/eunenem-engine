import { cpfValido } from '../../../../src/domain/arrecadacao/value-objects/dados-recebedor.js';
import { carregarTomadoresMes, type PendenciaTomador } from './tomadores.js';
import { emSnapshotDeLeitura } from '../admin-receita.js';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import type { Database } from '../../../../src/adapters/database.js';
import { localDateInSaoPaulo } from '../../pages/lib/receitaPeriodo.js';
import {
  loadReceitaDashboard,
  type MeioProvedorReceita,
  type ReceitaDashboard,
} from '../admin-receita.js';
import { assinarDps, carregarCertificado } from './assinatura.js';
import {
  CTRIB_NAC_PADRAO,
  type CampoConfig,
  descricaoDoServico,
  type NfseConfig,
  type NfseVariavel,
  type ProblemaConfig,
} from './config.js';
import {
  competenciaDoMes,
  dhEmiSaoPaulo,
  type DpsInput,
  type EnderecoTomador,
  formatarValorDps,
  montarDpsXml,
  numeroDpsPrevia,
  SERIE_DPS_PREVIA,
  type TotTrib,
} from './dps.js';

/**
 * Prévia (dry run) da NFS-e mensal da EuNeném — aperture-dh1k7.
 *
 * SÓ LEITURA. Nada aqui envia, emite ou cancela no Sistema Nacional, e nada
 * escreve no banco. A base fiscal exclui o adicional do cartão. O total é lido em
 * Receita: `loadReceitaDashboard` com o mês calendário de São Paulo como
 * período (taxas registradas por criado_em − cancelamentos por cancelado_em).
 * Agrupamento por CPF do recebedor mais recente, no mesmo snapshot.
 *
 * Resultado ≤ 0 → sem DPS. Sem CNPJ/município → sem DPS (config incompleta).
 * Sem certificado → DPS gerada e NÃO assinada, sinalizada. Com certificado →
 * assinada; falha de leitura do PFX vira `certificado_ilegivel`, sem detalhe.
 */

const tracer = trace.getTracer('eunenem-server');

export const VER_APLIC_PREVIA = 'eunenem-previa-1';

export class MesFuturoError extends Error {
  constructor() {
    super('nfse_mes_futuro');
    this.name = 'MesFuturoError';
  }
}

export type SituacaoMes = 'fechado' | 'em_andamento';

/** Compara com o mês corrente de São Paulo. Mês futuro não tem prévia. */
export function situacaoDoMes(mes: string, now: Date): SituacaoMes {
  competenciaDoMes(mes);
  const atual = localDateInSaoPaulo(now).slice(0, 7);
  if (mes > atual) throw new MesFuturoError();
  return mes === atual ? 'em_andamento' : 'fechado';
}

// ────────────────────────────────────────────────────────────────────
//  totTrib por regime (Anexo I: E0710, E0712, E0713)
// ────────────────────────────────────────────────────────────────────

export interface TotTribResolvido {
  readonly totTrib: TotTrib;
  /** A DPS seria recusada pelas regras do Sistema Nacional como está. */
  readonly pendente: boolean;
  readonly campo: Omit<CampoDps, 'grupo' | 'tag' | 'rotulo'>;
}

function resolverTotTrib(config: NfseConfig): TotTribResolvido {
  const regime = config.opSimpNac;
  if (regime.valor === '2') {
    return {
      totTrib: { tipo: 'indicador' },
      pendente: false,
      campo: {
        valor: 'indTotTrib=0',
        origem: 'derivado',
        aConfirmar: regime.origem === 'default',
        nota: 'MEI: não informa valor estimado de tributos (Decreto 8.264/2014).',
      },
    };
  }
  if (regime.valor === '3') {
    const sn = config.pTotTribSN;
    if (sn.valor !== null) {
      return {
        totTrib: { tipo: 'simples', pTotTribSN: sn.valor },
        pendente: false,
        campo: { valor: `pTotTribSN=${sn.valor}`, origem: 'env', aConfirmar: false, nota: null },
      };
    }
    return {
      totTrib: { tipo: 'indicador' },
      pendente: true,
      campo: {
        valor: 'indTotTrib=0',
        origem: 'default',
        aConfirmar: true,
        nota:
          'Seria RECUSADO: ME/EPP não pode informar indTotTrib (regra E0712). Defina NFSE_P_TOT_TRIB_SN com o percentual aproximado do Simples, definido com o contador.',
      },
    };
  }
  const p = config.pTotTrib;
  if (p.valor !== null) {
    return {
      totTrib: { tipo: 'percentual', ...p.valor },
      pendente: false,
      campo: {
        valor: `pTotTrib=${p.valor.fed}/${p.valor.est}/${p.valor.mun}`,
        origem: p.origem,
        aConfirmar: regime.origem === 'default',
        nota: 'Percentuais aproximados federal/estadual/municipal (Lei 12.741/2012).',
      },
    };
  }
  return {
    totTrib: { tipo: 'indicador' },
    pendente: true,
    campo: {
      valor: 'indTotTrib=0',
      origem: 'default',
      aConfirmar: true,
      nota:
        'Seria RECUSADO: não optante do Simples não pode informar indTotTrib (regra E0713). Defina NFSE_P_TOT_TRIB como "federal;estadual;municipal" (ex. 13.45;0.00;2.00), definido com o contador.',
    },
  };
}

// ────────────────────────────────────────────────────────────────────
//  Campos da DPS para a tabela da UI
// ────────────────────────────────────────────────────────────────────

export type OrigemCampo = 'ledger' | 'env' | 'default' | 'derivado' | 'fixo';

export interface CampoDps {
  readonly grupo: string;
  readonly tag: string;
  readonly rotulo: string;
  readonly valor: string;
  readonly origem: OrigemCampo;
  readonly aConfirmar: boolean;
  readonly nota: string | null;
}

const OMITIDO = '(omitido)';

function deConfig(
  grupo: string,
  tag: string,
  rotulo: string,
  campo: CampoConfig<string | null>,
  nota: string | null,
): CampoDps {
  return {
    grupo,
    tag,
    rotulo,
    valor: campo.valor ?? OMITIDO,
    origem: campo.origem,
    aConfirmar: campo.origem === 'default',
    nota: campo.origem === 'default' ? nota : null,
  };
}

const ROTULO_OP_SIMP_NAC: Record<string, string> = {
  '1': 'Não optante',
  '2': 'MEI',
  '3': 'ME/EPP',
};

function camposDaDps(dps: DpsInput, config: NfseConfig, totTrib: TotTribResolvido): CampoDps[] {
  const id = 'Identificação';
  const prest = 'Prestador';
  const serv = 'Serviço';
  const val = 'Valores e tributação';
  return [
    deConfig(id, 'tpAmb', 'Ambiente', config.ambiente, '1 = produção, 2 = homologação (produção restrita). Defina NFSE_AMBIENTE.'),
    {
      grupo: id,
      tag: 'leiaute',
      rotulo: 'Leiaute da DPS',
      valor: config.leiauteDps.valor,
      origem: config.leiauteDps.origem === 'env' ? 'env' : 'derivado',
      aConfirmar: false,
      nota:
        config.leiauteDps.valor === 'rtc-2026-11'
          ? 'Leiaute da Reforma (produção restrita 20261124): finNFSe/indDest no infDPS. Defina NFSE_LEIAUTE_DPS para trocar.'
          : 'Leiaute de produção (pack 20260209). Defina NFSE_LEIAUTE_DPS=rtc-2026-11 quando a produção migrar.',
    },
    {
      grupo: id,
      tag: 'dhEmi',
      rotulo: 'Data/hora de emissão',
      valor: dps.dhEmi,
      origem: 'derivado',
      aConfirmar: false,
      nota: 'Instante desta prévia. Na emissão real é o instante do envio.',
    },
    { grupo: id, tag: 'verAplic', rotulo: 'Versão do aplicativo', valor: dps.verAplic, origem: 'fixo', aConfirmar: false, nota: null },
    {
      grupo: id,
      tag: 'serie',
      rotulo: 'Série da DPS',
      valor: dps.serie,
      origem: 'fixo',
      aConfirmar: false,
      nota: 'Série de PRÉVIA. A emissão real usa a série própria (ex.: 00001).',
    },
    {
      grupo: id,
      tag: 'nDPS',
      rotulo: 'Número da DPS',
      valor: dps.nDPS,
      origem: 'fixo',
      aConfirmar: false,
      nota: 'Número de PRÉVIA. A emissão real usa a sequência da série, sem lacunas.',
    },
    {
      grupo: id,
      tag: 'dCompet',
      rotulo: 'Competência',
      valor: dps.dCompet,
      origem: 'derivado',
      aConfirmar: false,
      nota: 'Último dia do mês, conforme orientação do contador.',
    },
    { grupo: id, tag: 'tpEmit', rotulo: 'Emitente', valor: '1', origem: 'fixo', aConfirmar: false, nota: '1 = prestador.' },
    { grupo: id, tag: 'cLocEmi', rotulo: 'Município emissor (IBGE)', valor: dps.cLocEmi, origem: 'env', aConfirmar: false, nota: null },

    { grupo: prest, tag: 'CNPJ', rotulo: 'CNPJ do prestador', valor: dps.prestador.cnpj, origem: 'env', aConfirmar: false, nota: null },
    { ...deConfig(prest, 'IM', 'Inscrição municipal', config.inscricaoMunicipal, 'Inscrição informada pelo contador.'), aConfirmar: false },
    {
      ...deConfig(prest, 'opSimpNac', 'Situação no Simples Nacional', config.opSimpNac, null),
      nota:
        `${ROTULO_OP_SIMP_NAC[config.opSimpNac.valor] ?? ''}.` +
        (config.opSimpNac.origem === 'default' ? ' Regime tributário da empresa. Defina NFSE_OP_SIMP_NAC.' : ''),
    },
    deConfig(prest, 'regApTribSN', 'Regime de apuração (Simples)', config.regApTribSN, 'Só para ME/EPP (opSimpNac = 3).'),
    deConfig(prest, 'regEspTrib', 'Regime especial de tributação', config.regEspTrib, '0 = nenhum. Defina NFSE_REG_ESP_TRIB.'),

    {
      grupo: 'Tomador',
      tag: 'toma',
      rotulo: 'Tomador',
      valor: 'Recebedor mais recente identificado por CPF e nome',
      origem: 'fixo',
      aConfirmar: true,
      nota: 'Uma DPS por CPF por mês. Último cadastrado; indicação de troca na prévia.',
    },

    { grupo: serv, tag: 'cLocPrestacao', rotulo: 'Local da prestação (IBGE)', valor: dps.servico.cLocPrestacao, origem: 'env', aConfirmar: false, nota: null },
    { ...deConfig(serv, 'cTribNac', 'Código de tributação nacional', config.cTribNac, 'LC 116 item 10.02, desdobro 02, indicado pelo contador.'), aConfirmar: false },
    {
      ...deConfig(serv, 'xDescServ', 'Descrição do serviço', config.descricaoServico, 'Texto padrão. Defina NFSE_DESCRICAO_SERVICO ({competencia} vira o mês).'),
      valor: dps.servico.xDescServ,
    },
    deConfig(serv, 'cNBS', 'Código NBS', config.cNBS, 'Omitido. Defina NFSE_CNBS (9 dígitos) se exigido.'),

    {
      grupo: val,
      tag: 'vServ',
      rotulo: 'Valor do serviço (R$)',
      valor: formatarValorDps(dps.valores.vServCents),
      origem: 'ledger',
      aConfirmar: false,
      nota: 'Comissão do recebedor menos cancelamentos; adicional de cartão excluído.',
    },
    deConfig(val, 'tribISSQN', 'Tributação do ISSQN', config.tribISSQN, '1 = operação tributável. Defina NFSE_TRIB_ISSQN.'),
    deConfig(val, 'tpRetISSQN', 'Retenção do ISSQN', config.tpRetISSQN, '1 = não retido. Defina NFSE_TP_RET_ISSQN.'),
    deConfig(val, 'pAliq', 'Alíquota do ISSQN (%)', config.pAliq, 'Omitida: a alíquota vem da parametrização do município. Defina NFSE_ALIQUOTA_ISS se exigido.'),
    { grupo: val, tag: 'totTrib', rotulo: 'Total aproximado de tributos', ...totTrib.campo },
  ];
}

// ────────────────────────────────────────────────────────────────────
//  Prévia da DPS (pura)
// ────────────────────────────────────────────────────────────────────

export type PreviaDps =
  | { readonly status: 'sem_valor' }
  | { readonly status: 'config_incompleta'; readonly faltando: readonly string[] }
  | {
      readonly status: 'gerada';
      readonly idDps: string;
      readonly valorServico: string;
      readonly campos: readonly CampoDps[];
      readonly xml: string;
      /** totTrib incompatível com o regime: o Sistema Nacional recusaria. */
      readonly totTribPendente: boolean;
    };

const VARIAVEIS_BLOQUEANTES: readonly NfseVariavel[] = ['NFSE_PRESTADOR_CNPJ', 'NFSE_MUNICIPIO_IBGE'];

/**
 * DpsInput de UMA nota (tomador × competência). Compartilhado pela prévia e
 * pela emissão real (aperture-wp6j6): só série, número, verAplic e o instante
 * mudam entre as duas — os campos fiscais são exatamente os mesmos.
 */
export type DpsDaNota =
  | Exclude<PreviaDps, { status: 'gerada' }>
  | { readonly status: 'pronta'; readonly dps: DpsInput; readonly totTrib: TotTribResolvido };

export interface NumeracaoDps {
  readonly serie: string;
  readonly nDPS: string;
  readonly verAplic: string;
}

export function montarDpsDaNota(input: {
  readonly tomador?: { readonly cpf: string; readonly nome: string; readonly endereco?: EnderecoTomador };
  readonly mes: string;
  readonly resultadoCents: number;
  readonly config: NfseConfig;
  readonly now: Date;
  readonly numeracao: NumeracaoDps;
}): DpsDaNota {
  const { mes, resultadoCents, config, now, numeracao } = input;
  if (resultadoCents <= 0) return { status: 'sem_valor' };

  const { prestadorCnpj, municipioIbge } = config;
  if (prestadorCnpj === null || municipioIbge === null) {
    return {
      status: 'config_incompleta',
      faltando: config.problemas
        .map((p) => p.variavel)
        .filter((variavel) => VARIAVEIS_BLOQUEANTES.includes(variavel)),
    };
  }

  if (config.cTribNac.valor !== CTRIB_NAC_PADRAO) return { status: 'config_incompleta', faltando: ['NFSE_CTRIB_NAC'] };
  if (!input.tomador || !cpfValido(input.tomador.cpf) || !input.tomador.nome.trim()) return { status:'config_incompleta', faltando:['tomador_cpf_nome'] };
  const competencia = competenciaDoMes(mes);
  const totTrib = resolverTotTrib(config);
  const dps: DpsInput = {
    leiaute: config.leiauteDps.valor,
    tpAmb: config.ambiente.valor,
    dhEmi: dhEmiSaoPaulo(now),
    verAplic: numeracao.verAplic,
    serie: numeracao.serie,
    nDPS: numeracao.nDPS,
    dCompet: competencia.ultimoDia,
    cLocEmi: municipioIbge,
    prestador: {
      cnpj: prestadorCnpj,
      inscricaoMunicipal: config.inscricaoMunicipal.valor,
      opSimpNac: config.opSimpNac.valor,
      regApTribSN: config.regApTribSN.valor,
      regEspTrib: config.regEspTrib.valor,
    },
    tomador: input.tomador,
    ibscbs: config.ibscbs.valor === 'declarar',
    servico: {
      cLocPrestacao: municipioIbge,
      cTribNac: config.cTribNac.valor,
      cTribMun: '003',
      xDescServ: descricaoDoServico(config.descricaoServico.valor, competencia.rotulo),
      cNBS: config.cNBS.valor,
    },
    valores: {
      vServCents: resultadoCents,
      tribISSQN: config.tribISSQN.valor,
      tpRetISSQN: config.tpRetISSQN.valor,
      pAliq: config.pAliq.valor,
      totTrib: totTrib.totTrib,
    },
  };
  return { status: 'pronta', dps, totTrib };
}

export function montarPreviaDps(input: {
  readonly tomador?: { readonly cpf: string; readonly nome: string; readonly endereco?: EnderecoTomador };
  readonly ordinal?: number;
  readonly mes: string;
  readonly resultadoCents: number;
  readonly config: NfseConfig;
  readonly now: Date;
}): PreviaDps {
  const { mes, config } = input;
  const nota = montarDpsDaNota({
    ...input,
    numeracao: {
      serie: SERIE_DPS_PREVIA,
      nDPS: input.ordinal ? `${mes.replace('-', '')}${String(input.ordinal).padStart(8, '0')}` : numeroDpsPrevia(mes),
      verAplic: VER_APLIC_PREVIA,
    },
  });
  if (nota.status !== 'pronta') return nota;
  const { dps, totTrib } = nota;
  const resultadoCents = dps.valores.vServCents;
  const tomador = dps.tomador as { readonly cpf: string; readonly nome: string; readonly endereco?: EnderecoTomador };
  const { xml, idDps } = montarDpsXml(dps);
  return {
    status: 'gerada',
    idDps,
    valorServico: formatarValorDps(resultadoCents),
    campos: [...camposDaDps(dps, config, totTrib),
      { grupo:'Tomador',tag:'CPF',rotulo:'CPF do recebedor mais recente',valor:tomador.cpf,origem:'derivado',aConfirmar:true,nota:'Último recebedor cadastrado da campanha; decisão do operador para a prévia histórica.' },
      { grupo:'Tomador',tag:'xNome',rotulo:'Nome do recebedor mais recente',valor:tomador.nome,origem:'derivado',aConfirmar:true,nota:null },
      { grupo:'Tomador',tag:'end',rotulo:'Endereço do tomador',valor:tomador.endereco ? `${tomador.endereco.logradouro}, ${tomador.endereco.numero}${tomador.endereco.complemento ? ` ${tomador.endereco.complemento}` : ''} — ${tomador.endereco.bairro} — CEP ${tomador.endereco.cep} — IBGE ${tomador.endereco.cMun}` : OMITIDO,origem:'derivado',aConfirmar:!tomador.endereco,nota:tomador.endereco ? null : dps.ibscbs ? 'Recebedor sem endereço fiscal: com IBS/CBS declarado a nota fica de fora da emissão até o cadastro (E0234).' : 'Recebedor sem endereço fiscal: a DPS sai só com CPF e nome.' },
      { grupo:'Serviço',tag:'cTribMun',rotulo:'Código municipal',valor:'003',origem:'fixo',aConfirmar:false,nota:'Orientação do contador.' },
      dps.ibscbs
        ? { grupo:'IBS/CBS',tag:'IBSCBS',rotulo:'Classificação IBS/CBS',valor:'finNFSe=0; indFinal=1; cIndOp=100301; indDest=0; CST=000; cClassTrib=000001',origem:'fixo',aConfirmar:false,nota:'Alíquotas calculadas pelo Sistema Nacional, não informadas na DPS. Exige NBS (E0322) e endereço do tomador (E0234). NFSE_IBSCBS=omitir tira o grupo.' }
        : { grupo:'IBS/CBS',tag:'IBSCBS',rotulo:'Classificação IBS/CBS',valor:'omitido (NFSE_IBSCBS=omitir)',origem:'env',aConfirmar:false,nota:'Grupo IBSCBS não enviado (opcional no XSD); decisão do contador.' },
    ],
    xml,
    totTribPendente: totTrib.pendente,
  };
}

// ────────────────────────────────────────────────────────────────────
//  Assinatura opcional
// ────────────────────────────────────────────────────────────────────

export type AssinaturaPrevia =
  | {
      readonly status: 'assinada';
      /** CNPJ do CN do certificado (público), null se não houver. */
      readonly certificadoCnpj: string | null;
      readonly certificadoConfereComPrestador: boolean;
      readonly certificadoValidoAte: Date;
    }
  | { readonly status: 'nao_assinada'; readonly motivo: 'sem_certificado' | 'certificado_ilegivel' };

export function assinarPrevia(
  xml: string,
  idDps: string,
  config: NfseConfig,
): { readonly xml: string; readonly assinatura: AssinaturaPrevia } {
  if (config.certificado === null) {
    return { xml, assinatura: { status: 'nao_assinada', motivo: 'sem_certificado' } };
  }
  let material: ReturnType<typeof carregarCertificado>;
  try {
    material = carregarCertificado(config.certificado);
  } catch {
    return { xml, assinatura: { status: 'nao_assinada', motivo: 'certificado_ilegivel' } };
  }
  return {
    xml: assinarDps(xml, idDps, material),
    assinatura: {
      status: 'assinada',
      certificadoCnpj: material.cnpj,
      certificadoConfereComPrestador: material.cnpj !== null && material.cnpj === config.prestadorCnpj,
      certificadoValidoAte: material.validoAte,
    },
  };
}

// ────────────────────────────────────────────────────────────────────
//  Prévia completa (lê o read model da Receita)
// ────────────────────────────────────────────────────────────────────

export type AvisoPrevia =
  | 'mes_em_andamento'
  | 'resultado_nao_positivo'
  | 'config_com_problemas'
  | 'xml_nao_assinado'
  | 'certificado_de_outro_cnpj'
  | 'certificado_vencido'
  | 'inconsistencias_no_periodo'
  | 'detalhamento_nao_concilia'
  | 'tot_trib_pendente';

export interface PreviaMensal {
  readonly titularConsultadoEm: Date;
  readonly pendencias: readonly PendenciaTomador[];
  readonly notas: readonly { cpf: string; nome: string; resultadoCents: number; houveTroca: boolean; campanhas: readonly string[]; endereco: EnderecoTomador | null; dps: PreviaMensal['dps'] }[];
  readonly mes: string;
  readonly rotulo: string;
  readonly situacao: SituacaoMes;
  readonly periodo: { readonly de: string; readonly ate: string };
  readonly timezone: ReceitaDashboard['timezone'];
  readonly snapshotAt: Date;
  readonly valor: {
    readonly taxasRegistradasCents: number;
    readonly cancelamentosCents: number;
    readonly resultadoDeTaxasCents: number;
    readonly lancamentosRegistrados: number;
    readonly lancamentosCancelados: number;
    readonly pagamentosComTaxa: number;
  };
  readonly porMeioProvedor: readonly MeioProvedorReceita[];
  readonly adicionalCartao: ReceitaDashboard['cards']['periodo']['adicionalCartao'];
  readonly inconsistencias: ReceitaDashboard['inconsistencias'];
  readonly configuracao: { readonly problemas: readonly ProblemaConfig[] };
  readonly avisos: readonly AvisoPrevia[];
  readonly dps:
    | Exclude<PreviaDps, { status: 'gerada' }>
    | (Extract<PreviaDps, { status: 'gerada' }> & { readonly assinatura: AssinaturaPrevia });
}

export async function carregarPreviaMensal(
  db: Database,
  input: {
    readonly platformId: string;
    readonly mes: string;
    readonly now: Date;
    readonly config: NfseConfig;
  },
): Promise<PreviaMensal> {
  return tracer.startActiveSpan('nfse.previaMensal', async (span) => {
    try {
      span.setAttribute('nfse.mes', input.mes);
      // Rejeitar competência inválida/futura antes de adquirir conexão/snapshot.
      situacaoDoMes(input.mes, input.now);
      competenciaDoMes(input.mes);
      const previa = await emSnapshotDeLeitura(db, trx => previaMensal(trx, input));
      const geradas = previa.notas.filter(n => n.dps.status === 'gerada');
      const incompletas = previa.notas.filter(n => n.dps.status === 'config_incompleta');
      span.setAttribute('nfse.dps.status', previa.pendencias.length || incompletas.length ? 'pendente' : geradas.length ? 'gerada' : 'sem_valor');
      span.setAttribute('nfse.dps.geradas', geradas.length);
      span.setAttribute('nfse.dps.pendencias', previa.pendencias.length + incompletas.length);
      return previa;
    } catch (error: unknown) {
      if (error instanceof Error) span.recordException(error);
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
  });
}

async function previaMensal(
  db: Database,
  input: {
    readonly platformId: string;
    readonly mes: string;
    readonly now: Date;
    readonly config: NfseConfig;
  },
): Promise<PreviaMensal> {
  const { platformId, mes, now, config } = input;
  const situacao = situacaoDoMes(mes, now);
  const competencia = competenciaDoMes(mes);

  const dashboard = await loadReceitaDashboard(db, {
    platformId,
    periodo: { de: competencia.de, ate: competencia.ate, granularidade: 'mes' },
    now,
  });
  const card = dashboard.cards.periodo;

  const avisos: AvisoPrevia[] = [];
  if (situacao === 'em_andamento') avisos.push('mes_em_andamento');

  if (config.problemas.length > 0) avisos.push('config_com_problemas');
  const inc = dashboard.inconsistencias;
  if (inc.estornadoSemCancelamento.count > 0 || inc.canceladoSemEstorno.count > 0) {
    avisos.push('inconsistencias_no_periodo');
  }
  const dif = dashboard.conciliacao.diferencas.porMeioProvedor;
  if (dif.taxasRegistradasCents !== 0 || dif.cancelamentosCents !== 0) {
    avisos.push('detalhamento_nao_concilia');
  }

  const titulares = await carregarTomadoresMes(db, platformId, competencia.de, competencia.ate);
  const notas: PreviaMensal['notas'][number][] = [];
  for (const [i, tomador] of titulares.tomadores.entries()) {
    const gerada = montarPreviaDps({ mes, resultadoCents: tomador.resultadoCents, config, now, tomador: { cpf: tomador.cpf, nome: tomador.nome, ...(tomador.endereco ? { endereco: tomador.endereco } : {}) }, ordinal:i+1 });
    const dpsNota = gerada.status === 'gerada' ? { ...gerada, ...assinarPrevia(gerada.xml, gerada.idDps, config) } : gerada;
    notas.push({ houveTroca:tomador.houveTroca, campanhas:[...tomador.campanhas].sort(), endereco:tomador.endereco, cpf:tomador.cpf, nome:tomador.nome, resultadoCents:tomador.resultadoCents, dps:dpsNota });
  }
  if ((notas.length > 0 || titulares.pendencias.length === 0) && notas.every(n => n.resultadoCents <= 0)) avisos.push('resultado_nao_positivo');
  for (const nota of notas) {
    if (nota.dps.status !== 'gerada') continue;
    if (nota.dps.totTribPendente) avisos.push('tot_trib_pendente');
    const a = nota.dps.assinatura;
    if(a.status === 'nao_assinada') avisos.push('xml_nao_assinado');
    else {
      if(!a.certificadoConfereComPrestador) avisos.push('certificado_de_outro_cnpj');
      if(a.certificadoValidoAte.getTime() < now.getTime()) avisos.push('certificado_vencido');
    }
  }
  const dps = { status: 'sem_valor' as const }; // DTO legado: jamais nota agregada.

  return {
    titularConsultadoEm: now,
    pendencias: titulares.pendencias,
    notas,
    mes,
    rotulo: competencia.rotulo,
    situacao,
    periodo: { de: competencia.de, ate: competencia.ate },
    timezone: dashboard.timezone,
    snapshotAt: dashboard.snapshotAt,
    valor: {
      taxasRegistradasCents: card.taxasRegistradasCents,
      cancelamentosCents: card.cancelamentosCents,
      resultadoDeTaxasCents: card.resultadoDeTaxasCents,
      lancamentosRegistrados: card.lancamentosRegistrados,
      lancamentosCancelados: card.lancamentosCancelados,
      pagamentosComTaxa: card.pagamentosComTaxa,
    },
    porMeioProvedor: dashboard.porMeioProvedor,
    adicionalCartao: card.adicionalCartao,
    inconsistencias: dashboard.inconsistencias,
    configuracao: { problemas: config.problemas },
    avisos: [...new Set(avisos)],
    dps,
  };
}
