/**
 * aperture-gjx7j — "Legado e migração → Resgates 1.0" UI.
 *
 * Node-env pins in the repo's admin-UI style: renderToStaticMarkup of the pure
 * renderers with synthetic rows, route resolution, the money parsing helpers,
 * and source-level guards (no provider calls, explicit "não envia dinheiro").
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { perfilDaBusca } from '../../../apps/eunenem-server/pages/AdminResgatesLegadoPage.js';
import { resolveRoute } from '../../../apps/eunenem-server/pages/App.js';
import {
  type DetalheResgateLegado,
  motivoLabel,
  type PaginaResgatesLegado,
  parseValorCents,
  problemaRegistro,
} from '../../../apps/eunenem-server/pages/components/eunenem/admin/resgates-legado/contract.js';
import {
  HistoricoRegistros,
  MigradosTabs,
  RegistrarTransferencia,
  ResgateLegadoDetalhe,
  ResgateLegadoModal,
  ResgatesLegadoLista,
} from '../../../apps/eunenem-server/pages/components/eunenem/admin/resgates-legado/ResgatesLegado.js';

const appRequire = createRequire(
  new URL('../../../apps/eunenem-server/package.json', import.meta.url),
);
const { createElement } = appRequire('react') as {
  createElement: (type: unknown, props: Record<string, unknown>) => unknown;
};
const { renderToStaticMarkup } = appRequire('react-dom/server') as {
  renderToStaticMarkup: (n: unknown) => string;
};
const render = (c: unknown, props: Record<string, unknown>) =>
  renderToStaticMarkup(createElement(c, props));
const APP = join(__dirname, '../../../apps/eunenem-server');
const src = (rel: string) => readFileSync(join(APP, rel), 'utf8');
const noop = () => {};

const snapshot = {
  id: 's1',
  origem: 'fixture',
  snapshotTomadoEm: new Date('2026-12-01T03:00:00Z'),
  importadoEm: new Date(),
};

const PAGINA: PaginaResgatesLegado = {
  snapshot,
  items: [
    {
      legacyProfileId: 201,
      nome: 'Ana Silva',
      nomeResponsavel: 'Responsável Silva',
      temContaBancaria: true,
      saldoOriginalCents: 17633,
      registradoCents: 5000,
      saldoCents: 12633,
      status: 'disponivel_nao_solicitado',
    },
    {
      legacyProfileId: 204,
      nome: 'Dora Lima',
      nomeResponsavel: null,
      temContaBancaria: false,
      saldoOriginalCents: 8633,
      registradoCents: 0,
      saldoCents: 8633,
      status: 'a_pagar',
    },
  ],
  totalCount: 2,
  counts: { em_revisao: 0, a_pagar: 1, disponivel_nao_solicitado: 1, quitado: 3, sem_saldo: 0 },
  comSaldoCount: 2,
  totais: { saldoOriginalCents: 26266, registradoCents: 5000, saldoCents: 21266 },
};

const DETALHE: DetalheResgateLegado = {
  legacyProfileId: 203,
  nome: 'Carla Dias',
  nomeResponsavel: 'Responsável Dias',
  email: 'carla@example.test',
  status: 'em_revisao',
  motivos: ['pedido_unknown', 'registrado_excede_saldo'],
  podeRegistrar: false,
  versao: 2,
  brutoCents: 10000,
  taxasCents: 1367,
  liquidoSolicitadoCents: 0,
  liquidoDisponivelCents: 9000,
  taxaResgateCents: 367,
  saldoOriginalCents: 8633,
  transferidoLegadoCents: 0,
  aguardandoLiberacaoCents: 4500,
  aguardandoLiberacaoAntigoCents: 1800,
  registradoCents: 0,
  saldoCents: 8633,
  snapshot,
  contaBancaria: {
    banco: 77,
    agencia: '0001',
    agenciaDv: null,
    conta: '12203',
    contaDv: '9',
    tipo: 'conta_corrente',
    titular: 'Titular 203',
    documento: '00000000003',
  },
  pagamentos: [
    {
      origem: 'nova',
      legacyId: 3,
      paymentStatus: 4,
      paymentType: 'pix',
      criadoEm: '2025-03-10 14:30:00',
      brutoCents: 10000,
      liquidoCents: 9000,
      classe: 'disponivel_nao_solicitado',
      motivos: [],
      pedidoIds: [],
      presente: 'Fralda P ×2 + Body',
      presenteador: 'Vovó Rita',
      aguardandoContado: false,
    },
    {
      origem: 'nova',
      legacyId: 4,
      paymentStatus: 4,
      paymentType: 'pix',
      criadoEm: '2025-03-10 14:30:00',
      brutoCents: 10000,
      liquidoCents: 9000,
      classe: 'em_revisao',
      motivos: ['pedido_unknown'],
      pedidoIds: [1],
      presente: null,
      presenteador: null,
      aguardandoContado: false,
    },
    {
      origem: 'nova',
      legacyId: 5,
      paymentStatus: 2,
      paymentType: 'pix',
      criadoEm: '2026-06-01 10:00:00',
      brutoCents: 5000,
      liquidoCents: 4500,
      classe: 'aguardando_liberacao',
      motivos: [],
      pedidoIds: [],
      presente: 'Banheira',
      presenteador: null,
      aguardandoContado: true,
    },
    {
      origem: 'antiga',
      legacyId: 6,
      paymentStatus: 2,
      paymentType: 'pix',
      criadoEm: '2022-06-01 10:00:00',
      brutoCents: 2000,
      liquidoCents: 1800,
      classe: 'aguardando_liberacao',
      motivos: [],
      pedidoIds: [],
      presente: null,
      presenteador: 'Tio Beto',
      aguardandoContado: false,
    },
  ],
  pedidos: [
    {
      origem: 'nova',
      legacyId: 1,
      status: 'unknown',
      platform: 'none',
      criadoEm: '2025-03-11 09:00:00',
      amountCents: 9000,
      feeCents: 367,
      liquidoCents: 8633,
      classe: 'em_revisao',
      motivos: ['pedido_unknown'],
    },
  ],
  historico: [],
};

describe('routing', () => {
  it('resolves the sub-tab and the detail route', () => {
    expect(resolveRoute('/admin/migrados/resgates')).toEqual({ kind: 'admin-resgates-legado' });
    expect(resolveRoute('/admin/migrados/resgates/')).toEqual({ kind: 'admin-resgates-legado' });
    expect(resolveRoute('/admin/migrados/resgates/203')).toEqual({
      kind: 'admin-resgates-legado',
      legacyProfileId: 203,
    });
    expect(resolveRoute('/admin/migrados/resgates/abc').kind).toBe('not-found');
    expect(resolveRoute('/admin/migrados')).toEqual({ kind: 'admin-migrados' });
  });
  it('deep-links the detail modal through ?perfil= (aperture-vi6zx)', () => {
    expect(perfilDaBusca('?perfil=203')).toBe(203);
    expect(perfilDaBusca('?x=1&perfil=7')).toBe(7);
    for (const ruim of [
      '',
      '?perfil=',
      '?perfil=0',
      '?perfil=abc',
      '?perfil=-1',
      '?perfil=12345678901',
    ]) {
      expect(perfilDaBusca(ruim)).toBeNull();
    }
  });
});

describe('detail modal (aperture-vi6zx)', () => {
  const modal = (ocupado: boolean) =>
    renderToStaticMarkup(
      createElement(ResgateLegadoModal, {
        titulo: 'Perfil 1.0 #203',
        onFechar: noop,
        ocupado,
        children: createElement(ResgateLegadoDetalhe, {
          d: DETALHE,
          acoes: createElement(RegistrarTransferencia, {
            saldoCents: 1000,
            hoje: '2026-12-02',
            pending: false,
            error: null,
            onConfirmar: noop,
          }),
        }),
      }),
    );
  it('is an accessible dialog over the list carrying the detail and its actions', () => {
    const html = modal(false);
    expect(html).toMatch(
      /role="dialog" aria-modal="true" aria-labelledby="admin-resgates-legado-modal-titulo"/,
    );
    expect(html).toContain('id="admin-resgates-legado-modal-titulo"');
    expect(html).toContain('Perfil 1.0 #203');
    expect(html).toContain('Carla Dias');
    expect(html).toContain('Registrar transferência realizada');
    expect(html).toMatch(/<button[^>]*>Fechar<\/button>/);
    expect(html).not.toMatch(/disabled=""[^>]*>Fechar/);
  });
  it('cannot be closed while a registration or correction is in flight', () => {
    const html = modal(true);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Fechar<\/button>/);
    expect(html).toMatch(/aria-label="Fechar detalhes"[^>]*disabled=""/);
  });
  it('the page opens the detail in the modal over the list, not on another page', () => {
    const page = src('pages/AdminResgatesLegadoPage.tsx');
    expect(page).toContain('<ResgateLegadoModal');
    expect(page).toMatch(
      /<Detalhe\s+key=\{perfil\}\s+legacyProfileId=\{perfil\}\s+onFechar=\{fechar\}/,
    );
    expect(page).not.toContain('voltar para a lista');
    // Same write guarantees as before: the server's version travels with every write.
    expect(page).toContain(
      'registrar.mutate({ ...dados, legacyProfileId, versaoEsperada: d.versao })',
    );
    expect(page).toContain('corrigir.mutate({ ...dados, versaoEsperada: d.versao })');
  });
});

describe('tabs', () => {
  it('Resgates 1.0 is a sub-tab of Legado e migração, deep-linked', () => {
    const html = render(MigradosTabs, { active: 'resgates' });
    expect(html).toContain('href="/admin/migrados"');
    expect(html).toMatch(
      /href="\/admin\/migrados\/resgates" aria-current="page"[^>]*>Resgates 1.0/,
    );
    expect(src('pages/AdminMigradosPage.tsx')).toContain('<MigradosTabs active="usuarios" />');
  });
});

describe('list', () => {
  const html = render(ResgatesLegadoLista, {
    data: PAGINA,
    isFetching: false,
    error: null,
    busca: '',
    onBusca: noop,
    status: '',
    onStatus: noop,
    comSaldo: true,
    onComSaldo: noop,
    page: 1,
    pageSize: 50,
    onPage: noop,
    onVerDetalhes: noop,
  });
  it('renders search, status filter with server counts, totals, snapshot date and detail links', () => {
    expect(html).toContain('Buscar (nome, nº do perfil, CPF ou e-mail)');
    expect(html).toContain('Disponível, sem solicitação (1)');
    expect(html).toContain('Solicitado, a pagar (1)');
    expect(html).toMatch(/R\$\s126,33/);
    expect(html).toMatch(/R\$\s212,66/);
    expect(html).toContain('01/12/2026');
    expect(html).toContain('href="/admin/migrados/resgates?perfil=204"');
    expect(html).toContain('Ver detalhes');
  });
  it('defaults to "com saldo" and keeps "Todos" with its count (aperture-vi6zx)', () => {
    expect(html).toMatch(/<option value="com_saldo" selected="">Com saldo \(2\)<\/option>/);
    expect(html).toContain('<option value="todos">Todos (5)</option>');
    expect(html).toContain('<option value="" selected="">Todos os status</option>');
  });
  it('flags missing bank data without exposing any bank data', () => {
    expect(html).toContain('sem dados bancários');
    expect(html).not.toMatch(/Titular|Agência/);
    // "CPF" only appears in the search label (aperture-i8x75), never as data.
    expect(html.match(/CPF/g)).toHaveLength(1);
  });
});

describe('detail', () => {
  const html = render(ResgateLegadoDetalhe, { d: DETALHE });
  it('shows name/profile, origin, items, gross/fees/net, registered/balance and review reasons', () => {
    expect(html).toContain('Carla Dias');
    expect(html).toContain('perfil 1.0 #203');
    expect(html).toContain('1.0 nova #4');
    expect(html).toContain('Bruto (pagamentos a pagar)');
    expect(html).toContain('Taxas');
    expect(html).toContain('Já registrado aqui');
    expect(html).toContain('Em revisão');
    expect(html).toContain('pedido com status “unknown”');
    expect(html).toContain('registrado acima do saldo do snapshot ativo');
    expect(html).toContain('CPF: 00000000003');
  });
  it('shows the login e-mail and, per payment, the gift and who gave it (aperture-2ttnw)', () => {
    expect(html).toContain('E-mail do 1.0: carla@example.test');
    expect(html).toContain('Presente');
    expect(html).toContain('Fralda P ×2 + Body');
    expect(html).toContain('de Vovó Rita');
    expect(html).toContain('de Tio Beto');
  });
  it('separates awaiting release counted in the balance from the old one that is not', () => {
    expect(html).toContain('Aguardando liberação (no saldo)');
    expect(html).toMatch(/Aguardando liberação \(no saldo\)<\/dt><dd[^>]*>R\$\s45,00/);
    expect(html).toContain('Aguardando liberação (antigo, fora do saldo)');
    expect(html).toMatch(/R\$\s18,00/);
    expect(html).toContain('Aguardando liberação · entra no saldo');
    expect(html).toContain('Aguardando liberação (antigo) · não entra no saldo');
  });
});

describe('forms', () => {
  it('register starts as a single explicit button; history shows an empty state', () => {
    const html = render(RegistrarTransferencia, {
      saldoCents: 1000,
      hoje: '2026-12-02',
      pending: false,
      error: null,
      onConfirmar: noop,
    });
    expect(html).toContain('Registrar transferência realizada');
    expect(
      render(HistoricoRegistros, {
        historico: [],
        hoje: '2026-12-02',
        pending: false,
        error: null,
        onCorrigir: noop,
      }),
    ).toContain('Nenhuma transferência registrada aqui.');
  });
  it('history lists actor/date/reference/reason and offers correction only on live entries', () => {
    const h = (over: Partial<DetalheResgateLegado['historico'][number]>) => ({
      id: crypto.randomUUID(),
      tipo: 'transferencia' as const,
      valorCents: 5000,
      dataEfetiva: '2026-12-01',
      referenciaBancaria: 'E2E-1',
      motivo: 'PIX manual',
      ator: 'thacy@example.test',
      criadoEm: new Date('2026-12-02T15:00:00Z'),
      reverteId: null,
      revertida: false,
      ...over,
    });
    const html = render(HistoricoRegistros, {
      historico: [
        h({ revertida: true }),
        h({ tipo: 'reversao', valorCents: -5000 }),
        h({ valorCents: 4000 }),
      ],
      hoje: '2026-12-02',
      pending: false,
      error: null,
      onCorrigir: noop,
    });
    expect(html).toContain('thacy@example.test');
    expect(html).toContain('ref. E2E-1');
    expect(html).toContain('Motivo: PIX manual');
    expect(html).toContain('corrigida depois');
    expect(html.match(/Corrigir registro/g)).toHaveLength(1);
  });
  it('copy says it does not send money; no provider is reachable from the UI', () => {
    const ui = src('pages/components/eunenem/admin/resgates-legado/ResgatesLegado.tsx');
    expect(ui).toContain('Este registro não envia dinheiro.');
    expect(ui).toContain('Nenhum dinheiro será enviado.');
    for (const f of [
      ui,
      src('pages/AdminResgatesLegadoPage.tsx'),
      src('server/legado-resgates/admin.ts'),
      src('server/legado-resgates/importar.ts'),
    ]) {
      const imports = f
        .split('\n')
        .filter((l) => /^\s*(import|} from)\b/.test(l) || /from ['"]/.test(l));
      expect(imports.join('\n')).not.toMatch(/stripe|inter|repasse|pagamentos|payout/i);
      expect(f).not.toMatch(
        /repasses\.(aprovar|reenviar)|requestInterPayment|stripe\.(payouts|transfers)/i,
      );
    }
  });
});

describe('money helpers', () => {
  it('parses BRL input to integer cents', () => {
    expect(parseValorCents('150,00')).toBe(15000);
    expect(parseValorCents('1.234,56')).toBe(123456);
    expect(parseValorCents('R$ 12,5')).toBe(1250);
    expect(parseValorCents('99.90')).toBe(9990);
    expect(parseValorCents('10')).toBe(1000);
    for (const bad of ['', '0', '0,00', '-5', '1,234', '12,345', 'abc', '1.23.4'])
      expect(parseValorCents(bad)).toBeNull();
  });
  it('blocks review on invalid, excessive, future or incomplete input', () => {
    const ok = {
      valor: '10,00',
      dataEfetiva: '2026-12-01',
      referenciaBancaria: 'E2E',
      motivo: 'PIX',
    };
    expect(problemaRegistro(ok, 1000, '2026-12-02')).toBeNull();
    expect(problemaRegistro({ ...ok, valor: '10,01' }, 1000, '2026-12-02')).toMatch(/excede/);
    expect(problemaRegistro({ ...ok, dataEfetiva: '2026-12-03' }, 1000, '2026-12-02')).toMatch(
      /futura/,
    );
    expect(problemaRegistro({ ...ok, referenciaBancaria: ' ' }, 1000, '2026-12-02')).toMatch(
      /referência/,
    );
    expect(problemaRegistro({ ...ok, motivo: '' }, 1000, '2026-12-02')).toMatch(/motivo/);
  });
  it('labels unknown motivo codes verbatim', () => {
    expect(motivoLabel('pedido_failed')).toBe('pedido com status “failed”');
    expect(motivoLabel('xyz')).toBe('xyz');
    for (const code of [
      'pagamento_reatribuido',
      'valores_inconsistentes',
      'item_nao_disponivel_em_pedido',
      'item_inexistente',
      'provedor_duplicado',
      'snapshot_mudou_apos_registro',
    ]) {
      expect(motivoLabel(code)).not.toBe(code);
    }
  });
});
