import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ServerDeps } from '../../apps/eunenem-server/server/auth/setup.js';
import type { TrpcContext } from '../../apps/eunenem-server/server/trpc/context.js';
import { appRouter } from '../../apps/eunenem-server/server/trpc/router.js';
import { adminAuthOverrides } from '../helpers/admin-auth.js';
import { ReceitaLedgerSeed } from '../helpers/receita-ledger-seed.js';
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.js';

/**
 * aperture-r6725 — Despesas mês a mês, discriminado, contra Postgres real,
 * pelo router (`admin.despesas.mes`).
 *
 * O detalhe de um mês lista cada tarifa Stripe/Inter (data do débito em SP,
 * pagamento vinculado), cada pagamento ainda sem tarifa (pendente/falha/
 * franquia) e cada cobrança recorrente/manual. O resumo do mês é o MESMO
 * cálculo do painel (barra "Por mês" / card "Mês atual"), e os itens somam
 * exatamente esse resumo.
 *
 * Hoje = segunda 05/10/2037 12:00 SP (mesmo calendário do painel).
 */

const OTHER_PLATFORM = '00000000-0000-4000-8000-00000000d5e5';
const NOW = new Date('2037-10-05T15:00:00.000Z');

function sp(local: string): Date {
  return new Date(`${local}-03:00`);
}

let testDb: TestDatabase;
let seed: ReceitaLedgerSeed;

async function limpar() {
  await sql`DELETE FROM provider_fee_events`.execute(testDb.db);
  await sql`DELETE FROM provider_fee_sync`.execute(testDb.db);
  await sql`DELETE FROM provider_fee_inter_scans`.execute(testDb.db);
  await sql`DELETE FROM despesas_manuais_ajustes`.execute(testDb.db);
  await sql`DELETE FROM despesas_manuais_valores`.execute(testDb.db);
  await sql`DELETE FROM despesas_manuais`.execute(testDb.db);
  await seed.wipe();
}

beforeAll(async () => {
  testDb = await createTestDatabase({ isolated: true });
  seed = new ReceitaLedgerSeed(testDb.db);
}, 60000);

afterAll(async () => {
  await limpar();
  await testDb.teardown();
});

beforeEach(limpar);

function caller(opts: { sessao?: boolean; allowlist?: string[] } = {}) {
  const auth = adminAuthOverrides();
  const deps = {
    ...auth.depsOverrides,
    ...(opts.allowlist ? { adminAllowedEmails: new Set(opts.allowlist) } : {}),
    db: testDb.db,
    clock: () => NOW,
    logPiiHashSalt: 'despesas-mes-integration-salt',
    interFeeAccountRef: 'acct_fixture',
  } as unknown as ServerDeps;
  const ctx: TrpcContext = {
    deps,
    headers: opts.sessao === false ? new Headers() : auth.headers,
    resHeaders: new Headers(),
  };
  return appRouter.createCaller(ctx);
}

async function tarifa(input: {
  provider: 'stripe' | 'inter';
  amountCents: number;
  occurredAt: Date;
  paymentId: string | null;
}) {
  await sql`
    INSERT INTO provider_fee_events
      (provider, account_ref, environment, external_ref, payment_id, amount_cents,
       currency, occurred_at, observed_at, source)
    VALUES (${input.provider}, 'acct_fixture', 'live', ${`ref-${randomUUID()}`},
      ${input.paymentId}::uuid, ${input.amountCents}, 'brl', ${input.occurredAt},
      ${NOW}, 'fixture')
  `.execute(testDb.db);
}

async function sync(paymentId: string, status: 'pending' | 'confirmed' | 'failed') {
  await sql`
    INSERT INTO provider_fee_sync (payment_id, status, attempts, next_attempt_at, updated_at)
    VALUES (${paymentId}::uuid, ${status}, 1, ${NOW}, ${NOW})
  `.execute(testDb.db);
}

async function scan(dia: string, o: { sucesso?: Date; tentativas?: number; motivo?: string }) {
  await sql`
    INSERT INTO provider_fee_inter_scans (account_ref, day, last_success_at, last_reason, attempts)
    VALUES ('acct_fixture', ${dia}::date, ${o.sucesso ?? null}, ${o.motivo ?? null},
      ${o.tentativas ?? 0})
  `.execute(testDb.db);
}

async function cartao(campaignId: string, criadoEm: Date) {
  return (
    await seed.pagamento({
      campaignId,
      taxaCents: 500,
      criadoEm,
      provedor: 'stripe',
      metodo: 'credit_card',
    })
  ).idPagamento;
}

async function pix(campaignId: string, criadoEm: Date) {
  return (await seed.pagamento({ campaignId, taxaCents: 300, criadoEm, provedor: 'inter' }))
    .idPagamento;
}

interface Semeado {
  stripeSetembro: string;
  stripeVirada: string;
  stripePendente: string;
  stripeFalho: string;
  pixSetembro: string;
  pixFalho: string;
  pixFranquia: string;
}

/** Setembro/2037 com tudo o que o detalhe precisa discriminar. */
async function seedSetembro(): Promise<Semeado> {
  const campanha = await seed.campanha();
  const outra = await seed.campanha(OTHER_PLATFORM);

  // Stripe: duas tarifas em setembro; a de 30/09 23:59 SP ainda é setembro.
  const stripeSetembro = await cartao(campanha, sp('2037-09-10T10:00:00'));
  await sync(stripeSetembro, 'confirmed');
  await tarifa({
    provider: 'stripe',
    amountCents: 412,
    occurredAt: sp('2037-09-10T10:05:00'),
    paymentId: stripeSetembro,
  });
  const stripeVirada = await cartao(campanha, sp('2037-09-30T20:00:00'));
  await sync(stripeVirada, 'confirmed');
  await tarifa({
    provider: 'stripe',
    amountCents: 467,
    occurredAt: sp('2037-09-30T23:59:00'),
    paymentId: stripeVirada,
  });
  // 01/10 00:00 SP: outubro, fora de setembro.
  const stripeOutubro = await cartao(campanha, sp('2037-10-01T00:00:00'));
  await sync(stripeOutubro, 'confirmed');
  await tarifa({
    provider: 'stripe',
    amountCents: 999,
    occurredAt: sp('2037-10-01T00:00:00'),
    paymentId: stripeOutubro,
  });
  // Stripe sem tarifa: pendente e falha (pela data do pagamento).
  const stripePendente = await cartao(campanha, sp('2037-09-20T12:00:00'));
  await sync(stripePendente, 'pending');
  const stripeFalho = await cartao(campanha, sp('2037-09-21T12:00:00'));
  await sync(stripeFalho, 'failed');

  // Inter: uma tarifa vinculada, uma falha (dia esgotado), uma franquia.
  const pixSetembro = await pix(campanha, sp('2037-09-12T09:00:00'));
  await tarifa({
    provider: 'inter',
    amountCents: 99,
    occurredAt: sp('2037-09-12T09:01:00'),
    paymentId: pixSetembro,
  });
  const pixFalho = await pix(campanha, sp('2037-09-15T10:00:00'));
  await scan('2037-09-15', { tentativas: 8, motivo: 'unavailable' });
  const pixFranquia = await pix(campanha, sp('2037-09-16T10:00:00'));
  await scan('2037-09-16', { sucesso: NOW });

  // Sem vínculo: visível, fora do total.
  await tarifa({
    provider: 'inter',
    amountCents: 150,
    occurredAt: sp('2037-09-18T09:00:00'),
    paymentId: null,
  });
  // Outra plataforma: em nada.
  const alheio = await cartao(outra, sp('2037-09-11T12:00:00'));
  await tarifa({
    provider: 'stripe',
    amountCents: 9_999,
    occurredAt: sp('2037-09-11T12:00:00'),
    paymentId: alheio,
  });

  // Manuais: mensal (dia 4), corrigida em setembro; única em 20/09; mensal
  // do dia 20 (em outubro ainda não chegou).
  const admin = caller().admin.despesas.manuais;
  const servidor = await admin.criar({
    nome: 'Servidor',
    categoria: 'infra',
    valorCents: 10_000,
    tipo: { recorrencia: 'mensal', diaCobranca: 4, inicio: '2037-08-01' },
  });
  await admin.corrigirMes({
    id: servidor.id,
    mes: '2037-09',
    valorCents: 12_345,
    nota: 'Uso extra',
  });
  await admin.criar({
    nome: 'Domínio',
    valorCents: 2_500,
    tipo: { recorrencia: 'unica', data: '2037-09-20' },
  });
  await admin.criar({
    nome: 'Ferramenta',
    valorCents: 5_000,
    tipo: { recorrencia: 'mensal', diaCobranca: 20, inicio: '2037-09-01' },
  });

  return {
    stripeSetembro,
    stripeVirada,
    stripePendente,
    stripeFalho,
    pixSetembro,
    pixFalho,
    pixFranquia,
  };
}

function soma(itens: readonly { valorCents: number }[]): number {
  return itens.reduce((s, i) => s + i.valorCents, 0);
}

function valores(b: {
  de: string;
  ate: string;
  stripeCents: number;
  interCents: number;
  manualCents: number;
  totalCents: number;
  naoVinculadas: unknown;
  cobertura: unknown;
}) {
  return {
    de: b.de,
    ate: b.ate,
    stripeCents: b.stripeCents,
    interCents: b.interCents,
    manualCents: b.manualCents,
    totalCents: b.totalCents,
    naoVinculadas: b.naoVinculadas,
    cobertura: b.cobertura,
  };
}

describe('Despesas do mês — mesmo total do painel, discriminado', () => {
  it('setembro: resumo = barra "Por mês"; itens somam exatamente o resumo', async () => {
    const s = await seedSetembro();
    const painel = await caller().admin.despesas.painel();
    const barra = painel.meses.find((m) => m.de === '2037-09-01');
    if (!barra) throw new Error('sem setembro no painel');

    const d = await caller().admin.despesas.mes({ mes: '2037-09' });
    expect(d.mes).toBe('2037-09');
    expect(valores(d.resumo)).toEqual(valores(barra));
    expect(d.resumo).toMatchObject({
      de: '2037-09-01',
      ate: '2037-10-01',
      stripeCents: 412 + 467,
      interCents: 99,
      manualCents: 12_345 + 2_500 + 5_000,
      totalCents: 412 + 467 + 99 + 12_345 + 2_500 + 5_000,
    });

    // Itens = resumo, categoria por categoria.
    expect(soma(d.stripe.tarifas)).toBe(d.resumo.stripeCents);
    expect(soma(d.inter.tarifas)).toBe(d.resumo.interCents);
    expect(soma(d.manuais)).toBe(d.resumo.manualCents);
    expect(soma(d.stripe.tarifas) + soma(d.inter.tarifas) + soma(d.manuais)).toBe(
      d.resumo.totalCents,
    );
    expect({ count: d.naoVinculadas.length, cents: soma(d.naoVinculadas) }).toEqual(
      d.resumo.naoVinculadas,
    );

    // Cada tarifa: data do débito em SP, pagamento vinculado, em ordem.
    expect(
      d.stripe.tarifas.map((t) => [t.dia, t.valorCents, t.idPagamento, t.pagamentoDia]),
    ).toEqual([
      ['2037-09-10', 412, s.stripeSetembro, '2037-09-10'],
      ['2037-09-30', 467, s.stripeVirada, '2037-09-30'],
    ]);
    expect(d.stripe.tarifas[1]?.ocorridaEm).toBe(sp('2037-09-30T23:59:00').toISOString());
    expect(d.inter.tarifas.map((t) => [t.dia, t.valorCents, t.idPagamento])).toEqual([
      ['2037-09-12', 99, s.pixSetembro],
    ]);
    expect(d.naoVinculadas.map((t) => [t.provedor, t.dia, t.valorCents])).toEqual([
      ['inter', '2037-09-18', 150],
    ]);

    // Pagamentos sem tarifa observada: mesma semântica (e contagem) da cobertura.
    expect(d.stripe.semTarifa.map((p) => [p.idPagamento, p.dia, p.status])).toEqual([
      [s.stripePendente, '2037-09-20', 'pending'],
      [s.stripeFalho, '2037-09-21', 'failed'],
    ]);
    expect(d.inter.semTarifa.map((p) => [p.idPagamento, p.dia, p.status])).toEqual([
      [s.pixFalho, '2037-09-15', 'failed'],
      [s.pixFranquia, '2037-09-16', 'no_fee'],
    ]);
    for (const provedor of ['stripe', 'inter'] as const) {
      const c = d.resumo.cobertura[provedor];
      const sem = d[provedor].semTarifa;
      expect(sem.filter((p) => p.status === 'pending')).toHaveLength(c.pendentes);
      expect(sem.filter((p) => p.status === 'failed')).toHaveLength(c.falhos);
      expect(sem.filter((p) => p.status === 'no_fee')).toHaveLength(c.semTarifa ?? 0);
    }

    // Manuais: cada cobrança, com a correção e a nota.
    expect(d.manuais.map((m) => [m.dia, m.nome, m.valorCents, m.nota])).toEqual([
      ['2037-09-04', 'Servidor', 12_345, 'Uso extra'],
      ['2037-09-20', 'Domínio', 2_500, null],
      ['2037-09-20', 'Ferramenta', 5_000, null],
    ]);
    expect(d.manuais[0]).toMatchObject({ categoria: 'infra', recorrencia: 'mensal' });
    expect(d.manuais).toHaveLength(d.resumo.cobertura.manual.confirmados);
  });

  it('mês corrente: igual à barra parcial; cobrança manual futura (20/10) não entra', async () => {
    await seedSetembro();
    const painel = await caller().admin.despesas.painel();
    const corrente = painel.meses.at(-1);
    if (!corrente) throw new Error('sem mês corrente');
    const d = await caller().admin.despesas.mes({ mes: '2037-10' });
    expect(valores(d.resumo)).toEqual(valores(corrente));
    expect(d.resumo.totalCents).toBe(painel.kpis.mesAtual.totalCents);
    expect(d.stripe.tarifas.map((t) => t.valorCents)).toEqual([999]);
    expect(d.manuais.map((m) => [m.dia, m.nome, m.valorCents])).toEqual([
      ['2037-10-04', 'Servidor', 10_000],
    ]);
    expect(soma(d.stripe.tarifas) + soma(d.inter.tarifas) + soma(d.manuais)).toBe(
      d.resumo.totalCents,
    );
    expect(d.limites).toEqual({ primeiroMes: '2026-09', ultimoMes: '2037-10' });
  });

  it('mês fora da janela de 12 meses também é discriminado', async () => {
    const campanha = await seed.campanha();
    const antigo = await cartao(campanha, sp('2036-01-10T12:00:00'));
    await tarifa({
      provider: 'stripe',
      amountCents: 7_777,
      occurredAt: sp('2036-01-10T12:00:00'),
      paymentId: antigo,
    });
    const d = await caller().admin.despesas.mes({ mes: '2036-01' });
    expect(d.resumo).toMatchObject({ stripeCents: 7_777, totalCents: 7_777 });
    expect(d.stripe.tarifas.map((t) => [t.idPagamento, t.valorCents])).toEqual([[antigo, 7_777]]);
    // Sem linha de sync: pendente, nunca zero.
    expect(d.stripe.semTarifa.map((p) => p.status)).toEqual(['pending']);
    expect(d.resumo.cobertura.stripe).toEqual({ confirmados: 0, pendentes: 1, falhos: 0 });
  });

  it('mês futuro é recusado (BAD_REQUEST)', async () => {
    await expect(caller().admin.despesas.mes({ mes: '2037-11' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });

  it('leitura pura: nada é gravado', async () => {
    await seedSetembro();
    const contar = async () =>
      (
        await sql<{ n: string }>`SELECT
          (SELECT count(*) FROM provider_fee_events) + (SELECT count(*) FROM provider_fee_sync)
          + (SELECT count(*) FROM despesas_manuais_ajustes) AS n`.execute(testDb.db)
      ).rows[0]?.n;
    const antes = await contar();
    await caller().admin.despesas.mes({ mes: '2037-09' });
    expect(await contar()).toBe(antes);
  });

  it('bloqueia sem sessão (UNAUTHORIZED) e fora da allowlist (FORBIDDEN)', async () => {
    await expect(
      caller({ sessao: false }).admin.despesas.mes({ mes: '2037-09' }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      caller({ allowlist: ['outra-pessoa@example.com'] }).admin.despesas.mes({ mes: '2037-09' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
