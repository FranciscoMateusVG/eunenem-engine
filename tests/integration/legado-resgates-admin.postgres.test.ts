import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  corrigirRegistro,
  detalharResgate,
  listarResgates,
  ResgateLegadoConflitoError,
  ResgateLegadoInvalidoError,
  registrarTransferencia,
} from '../../apps/eunenem-server/server/legado-resgates/admin.js';
import { gravarSnapshotLegado } from '../../apps/eunenem-server/server/legado-resgates/importar.js';
import {
  contaSintetica,
  leituraSintetica,
  pagamentoSintetico,
  pedidoSintetico,
  perfilSintetico,
} from '../helpers/legado-read-model-seed.js';
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.js';

let rig: TestDatabase;
const now = new Date('2026-12-02T15:00:00Z');
const ATOR = 'thacy@example.test';

function leituraBase() {
  return leituraSintetica({
    pagamentos: [
      pagamentoSintetico({ familia: 'nova', id: 1, profileId: 201 }),
      pagamentoSintetico({ familia: 'nova', id: 2, profileId: 201 }),
      pagamentoSintetico({
        familia: 'antiga',
        id: 1,
        profileId: 202,
        presente: 'Carrinho de passeio',
        presenteador: 'Tia Joana',
      }),
      pagamentoSintetico({ familia: 'nova', id: 3, profileId: 203 }),
      pagamentoSintetico({ familia: 'nova', id: 4, profileId: 203 }),
      pagamentoSintetico({ familia: 'nova', id: 5, profileId: 204 }),
      pagamentoSintetico({ familia: 'nova', id: 6, profileId: 205 }),
    ],
    pedidos: [
      pedidoSintetico({ familia: 'antiga', id: 1, profileId: 202, amount: 9000 }),
      pedidoSintetico({ familia: 'nova', id: 1, profileId: 203, amount: 9000, status: 'unknown' }),
      pedidoSintetico({
        familia: 'nova',
        id: 2,
        profileId: 205,
        amount: 9000,
        status: 'transferred',
      }),
    ],
    vinculos: [
      { familia: 'antiga', pedidoId: 1, pagamentoId: 1 },
      { familia: 'nova', pedidoId: 1, pagamentoId: 4 },
      { familia: 'nova', pedidoId: 2, pagamentoId: 6 },
    ],
    perfis: [
      perfilSintetico(201, 'Ana Silva', 'Ana.Silva@Example.test'),
      perfilSintetico(202, 'Bruna Costa', 'bruna@example.test'),
      perfilSintetico(203, 'Carla Dias'),
      perfilSintetico(204, 'Dora Lima'),
      perfilSintetico(205, 'Eva Rocha'),
    ],
    contas: [
      contaSintetica(201),
      contaSintetica(202),
      // Legacy bank_accounts.document_number is free text: a masked CPF must match too.
      { ...contaSintetica(203), documento: '529.982.247-25' },
      contaSintetica(205),
    ],
  });
}
const opts = {
  origem: 'fixture-sintetica',
  snapshotTomadoEm: new Date('2026-12-01T03:00:00Z'),
  ator: 'test',
};

beforeAll(async () => {
  rig = await createTestDatabase({ isolated: true });
  await gravarSnapshotLegado(rig.db, leituraBase(), opts);
}, 120_000);
afterAll(async () => {
  await rig?.teardown();
});

async function detalhe(id: number) {
  const d = await detalharResgate(rig.db, id);
  if (!d) throw new Error(`profile ${id} not found`);
  return d;
}
function registrar(
  id: number,
  valorCents: number,
  versaoEsperada: number,
  extra: Partial<{ idempotencyKey: string; referenciaBancaria: string }> = {},
) {
  return registrarTransferencia(
    rig.db,
    ATOR,
    {
      legacyProfileId: id,
      valorCents,
      dataEfetiva: '2026-12-01',
      referenciaBancaria: extra.referenciaBancaria ?? `E2E-${randomUUID().slice(0, 8)}`,
      motivo: 'Transferência manual via PIX após contato',
      idempotencyKey: extra.idempotencyKey ?? randomUUID(),
      versaoEsperada,
    },
    now,
  );
}

describe('Resgates 1.0 admin: list + detail', () => {
  it('lists the active snapshot with status, without confusing "não solicitado" and "a pagar"', async () => {
    const page = await listarResgates(rig.db, { page: 1, pageSize: 50 });
    const byId = Object.fromEntries(page.items.map((i) => [i.legacyProfileId, i]));
    expect(byId[201]).toMatchObject({
      status: 'disponivel_nao_solicitado',
      saldoCents: 18000,
      temContaBancaria: true,
    });
    expect(byId[202]).toMatchObject({ status: 'a_pagar', saldoCents: 9000 - 367 });
    expect(byId[203]).toMatchObject({ status: 'em_revisao', saldoCents: 9000 });
    expect(byId[204]).toMatchObject({
      status: 'disponivel_nao_solicitado',
      saldoCents: 9000,
      temContaBancaria: false,
    });
    expect(byId[205]).toMatchObject({ status: 'quitado', saldoCents: 0 });
    expect(page.totalCount).toBe(5);
    expect(page.counts).toEqual({
      em_revisao: 1,
      a_pagar: 1,
      disponivel_nao_solicitado: 2,
      quitado: 1,
      sem_saldo: 0,
    });
    expect(page.totais.saldoCents).toBe(18000 + (9000 - 367) + 9000 + 9000);
    expect(page.snapshot?.snapshotTomadoEm).toEqual(opts.snapshotTomadoEm);
    // The list never carries bank data.
    expect(JSON.stringify(page)).not.toMatch(/documento|Titular|0000000/);
  });

  it('searches by name or profile id and filters by status', async () => {
    expect(
      (await listarResgates(rig.db, { busca: 'bruna', page: 1, pageSize: 50 })).items.map(
        (i) => i.legacyProfileId,
      ),
    ).toEqual([202]);
    expect(
      (await listarResgates(rig.db, { busca: '204', page: 1, pageSize: 50 })).items.map(
        (i) => i.legacyProfileId,
      ),
    ).toEqual([204]);
    const filtrado = await listarResgates(rig.db, {
      status: 'disponivel_nao_solicitado',
      page: 1,
      pageSize: 50,
    });
    expect(filtrado.items.map((i) => i.legacyProfileId)).toEqual([201, 204]);
    expect(filtrado.totalCount).toBe(2);
    const paginado = await listarResgates(rig.db, { page: 2, pageSize: 2 });
    expect(paginado.items.map((i) => i.legacyProfileId)).toEqual([203, 204]);
  });

  it('searches by the beneficiary CPF, with or without mask, exact match only (aperture-i8x75)', async () => {
    const ids = async (busca: string, extra: { comSaldo?: boolean } = {}) => {
      const r = await listarResgates(rig.db, { busca, ...extra, page: 1, pageSize: 50 });
      return { ids: r.items.map((i) => i.legacyProfileId), total: r.totalCount };
    };
    expect(await ids('52998224725')).toEqual({ ids: [203], total: 1 });
    expect(await ids('529.982.247-25')).toEqual({ ids: [203], total: 1 });
    expect(await ids(' 529.982.247-25 ', { comSaldo: true })).toEqual({ ids: [203], total: 1 });
    expect(await ids('00000000002')).toEqual({ ids: [202], total: 1 });
    expect(await ids('000.000.000-02')).toEqual({ ids: [202], total: 1 });
    // Exact match: a partial CPF or an unknown one finds nobody.
    expect(await ids('529.982.247-2')).toEqual({ ids: [], total: 0 });
    expect(await ids('11144477735')).toEqual({ ids: [], total: 0 });
    // Name and profile-id search keep working.
    expect((await ids('carla')).ids).toEqual([203]);
    expect((await ids('203')).ids).toEqual([203]);
  });

  it('searches by the login e-mail, exact and case-insensitive (aperture-2ttnw)', async () => {
    const ids = async (busca: string, extra: { comSaldo?: boolean } = {}) => {
      const r = await listarResgates(rig.db, { busca, ...extra, page: 1, pageSize: 50 });
      return { ids: r.items.map((i) => i.legacyProfileId), total: r.totalCount };
    };
    expect(await ids('ana.silva@example.test')).toEqual({ ids: [201], total: 1 });
    expect(await ids(' ANA.SILVA@EXAMPLE.TEST ', { comSaldo: true })).toEqual({
      ids: [201],
      total: 1,
    });
    expect(await ids('Bruna@Example.Test')).toEqual({ ids: [202], total: 1 });
    // Exact: a fragment or a LIKE wildcard finds nobody.
    expect(await ids('ana.silva@example')).toEqual({ ids: [], total: 0 });
    expect(await ids('%@example.test')).toEqual({ ids: [], total: 0 });
    expect(await ids('ninguem@example.test')).toEqual({ ids: [], total: 0 });
    // The list itself never carries the e-mail.
    const page = await listarResgates(rig.db, {
      busca: 'bruna@example.test',
      page: 1,
      pageSize: 50,
    });
    expect(JSON.stringify(page)).not.toMatch(/@/);
  });

  it('detail shows the login e-mail and, per payment, the gift and who gave it', async () => {
    const d = await detalhe(202);
    expect(d.email).toBe('bruna@example.test');
    expect(d.pagamentos).toEqual([
      expect.objectContaining({
        legacyId: 1,
        presente: 'Carrinho de passeio',
        presenteador: 'Tia Joana',
        aguardandoContado: false,
      }),
    ]);
    const semDados = await detalhe(203);
    expect(semDados.email).toBeNull();
    expect(semDados.pagamentos.every((p) => p.presente === null && p.presenteador === null)).toBe(
      true,
    );
  });

  it('detail shows origin, items, gross/fees/net, bank data and snapshot date', async () => {
    const d = await detalhe(202);
    expect(d).toMatchObject({
      legacyProfileId: 202,
      nome: 'Bruna Costa',
      brutoCents: 10000,
      liquidoSolicitadoCents: 8633,
      registradoCents: 0,
      saldoCents: 8633,
      podeRegistrar: true,
      contaBancaria: { titular: 'Titular 202', banco: 77 },
    });
    expect(d.pagamentos).toEqual([
      expect.objectContaining({
        origem: 'antiga',
        legacyId: 1,
        classe: 'solicitado',
        brutoCents: 10000,
        liquidoCents: 9000,
      }),
    ]);
    expect(d.pedidos).toEqual([
      expect.objectContaining({
        origem: 'antiga',
        legacyId: 1,
        amountCents: 9000,
        feeCents: 367,
        liquidoCents: 8633,
      }),
    ]);
    expect(d.snapshot.snapshotTomadoEm).toEqual(opts.snapshotTomadoEm);
    expect(await detalharResgate(rig.db, 999_999)).toBeNull();
  });
});

describe('Registrar transferência realizada', () => {
  it('records once, updates the balance and audits without bank data', async () => {
    const before = await detalhe(201);
    const r = await registrar(201, 5000, before.versao);
    expect(r.replay).toBe(false);
    const after = await detalhe(201);
    expect(after).toMatchObject({
      registradoCents: 5000,
      saldoCents: 18000 - 5000,
      versao: before.versao + 1,
    });
    expect(after.historico[0]).toMatchObject({
      tipo: 'transferencia',
      valorCents: 5000,
      ator: ATOR,
      revertida: false,
    });
    const audit = await sql<{ detalhes: unknown }>`
      SELECT detalhes FROM legado_auditoria WHERE acao = 'registrar_transferencia' AND legacy_profile_id = 201
    `.execute(rig.db);
    expect(audit.rows).toHaveLength(1);
    expect(JSON.stringify(audit.rows[0]?.detalhes)).not.toMatch(
      /documento|agencia|"conta|Titular|0000000/,
    );
  });

  it('replaying the same idempotency key does not double-book', async () => {
    const d = await detalhe(202);
    const key = randomUUID();
    const input = {
      legacyProfileId: 202,
      valorCents: 1000,
      dataEfetiva: '2026-12-01',
      referenciaBancaria: 'E2E-REPLAY',
      motivo: 'PIX manual',
      idempotencyKey: key,
      versaoEsperada: d.versao,
    };
    const a = await registrarTransferencia(rig.db, ATOR, input, now);
    const b = await registrarTransferencia(rig.db, ATOR, input, now);
    expect(b).toMatchObject({ replay: true, id: a.id });
    expect((await detalhe(202)).registradoCents).toBe(1000);
    await expect(
      registrarTransferencia(rig.db, ATOR, { ...input, valorCents: 2000 }, now),
    ).rejects.toBeInstanceOf(ResgateLegadoConflitoError);
  });

  it('concurrent clicks from a stale screen: exactly one wins', async () => {
    const d = await detalhe(204);
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => registrar(204, 1000, d.versao)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected.every((r) => r.reason instanceof ResgateLegadoConflitoError)).toBe(true);
    expect((await detalhe(204)).registradoCents).toBe(1000);
  });

  it('concurrent same-key requests produce a single baixa', async () => {
    const d = await detalhe(204);
    const key = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        registrar(204, 500, d.versao, { idempotencyKey: key, referenciaBancaria: 'E2E-SAME' }),
      ),
    );
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
    expect((await detalhe(204)).registradoCents).toBe(1500);
  });

  it('missing bank data does not block (bank reference is mandatory anyway)', async () => {
    const d = await detalhe(204);
    expect(d).toMatchObject({ contaBancaria: null, podeRegistrar: true });
  });

  it('rejects amounts above the balance', async () => {
    const d = await detalhe(202);
    await expect(registrar(202, d.saldoCents + 1, d.versao)).rejects.toThrow(/excede o saldo/);
    await expect(registrar(202, d.saldoCents, d.versao)).resolves.toMatchObject({ replay: false });
    expect(await detalhe(202)).toMatchObject({ saldoCents: 0, status: 'quitado' });
  });

  it('blocks em revisão profiles (shown, not zeroed)', async () => {
    const d = await detalhe(203);
    expect(d).toMatchObject({ status: 'em_revisao', podeRegistrar: false, saldoCents: 9000 });
    expect(d.motivos).toContain('pedido_unknown');
    await expect(registrar(203, 100, d.versao)).rejects.toBeInstanceOf(ResgateLegadoInvalidoError);
  });

  it('validates cents, effective date and mandatory fields', async () => {
    const d = await detalhe(201);
    const base = {
      legacyProfileId: 201,
      valorCents: 100,
      dataEfetiva: '2026-12-01',
      referenciaBancaria: 'E2E-X',
      motivo: 'PIX',
      idempotencyKey: randomUUID(),
      versaoEsperada: d.versao,
    };
    for (const bad of [
      { valorCents: 0 },
      { valorCents: 10.5 },
      { dataEfetiva: '2026-12-03' },
      { dataEfetiva: '2026-02-30' },
      { referenciaBancaria: '   ' },
      { motivo: '' },
    ]) {
      await expect(
        registrarTransferencia(rig.db, ATOR, { ...base, ...bad }, now),
      ).rejects.toBeInstanceOf(ResgateLegadoInvalidoError);
    }
  });

  it('baixas are append-only at the database level', async () => {
    await expect(sql`UPDATE legado_baixas SET valor_cents = 1`.execute(rig.db)).rejects.toThrow(
      /append-only/,
    );
    await expect(sql`DELETE FROM legado_baixas`.execute(rig.db)).rejects.toThrow(/append-only/);
  });
});

describe('Corrigir registro', () => {
  it('reverses with an audited entry, keeps the original, and can re-register a corrected value', async () => {
    const d = await detalhe(201);
    const original = d.historico.find((h) => h.tipo === 'transferencia');
    if (!original) throw new Error('no original');
    await expect(
      corrigirRegistro(
        rig.db,
        ATOR,
        {
          baixaId: original.id,
          motivo: ' ',
          idempotencyKey: randomUUID(),
          versaoEsperada: d.versao,
        },
        now,
      ),
    ).rejects.toBeInstanceOf(ResgateLegadoInvalidoError);

    const r = await corrigirRegistro(
      rig.db,
      ATOR,
      {
        baixaId: original.id,
        motivo: 'Valor digitado errado; comprovante mostra R$ 40,00',
        idempotencyKey: randomUUID(),
        versaoEsperada: d.versao,
        novo: { valorCents: 4000, dataEfetiva: '2026-12-01', referenciaBancaria: 'E2E-CORRIGIDO' },
      },
      now,
    );
    expect(r.novoId).toBeTruthy();
    const after = await detalhe(201);
    expect(after.registradoCents).toBe(4000);
    expect(after.historico.map((h) => [h.tipo, h.valorCents, h.revertida])).toEqual(
      expect.arrayContaining([
        ['transferencia', 5000, true],
        ['reversao', -5000, false],
        ['transferencia', 4000, false],
      ]),
    );
    await expect(
      corrigirRegistro(
        rig.db,
        ATOR,
        {
          baixaId: original.id,
          motivo: 'de novo',
          idempotencyKey: randomUUID(),
          versaoEsperada: after.versao,
        },
        now,
      ),
    ).rejects.toThrow(/já foi corrigid/);
  });
});

describe('newer snapshot', () => {
  it('registered above the new snapshot balance puts the profile under review', async () => {
    const base = leituraBase();
    // 202's request disappears from the new snapshot and the payment shrinks → balance below what was registered.
    const leitura = leituraSintetica({
      pagamentos: base.pagamentos.map((p) =>
        p.familia === 'antiga' && p.id === 1 ? { ...p, expectedLiquidPayment: 10 } : p,
      ),
      pedidos: base.pedidos.filter((p) => !(p.familia === 'antiga' && p.id === 1)),
      vinculos: base.vinculos.filter((v) => v.familia !== 'antiga'),
      perfis: base.perfis,
      contas: base.contas,
    });
    await gravarSnapshotLegado(rig.db, leitura, {
      ...opts,
      snapshotTomadoEm: new Date('2026-12-02T03:00:00Z'),
    });
    const d = await detalhe(202);
    expect(d).toMatchObject({ status: 'em_revisao', podeRegistrar: false });
    expect(d.motivos).toContain('registrado_excede_saldo');
    expect(d.snapshot.snapshotTomadoEm).toEqual(new Date('2026-12-02T03:00:00Z'));
  });

  it('a profile with baixas that vanishes from the active snapshot stays listed, under review', async () => {
    const base = leituraBase();
    const leitura = leituraSintetica({
      pagamentos: base.pagamentos.filter((p) => p.profileId !== 201),
      pedidos: base.pedidos,
      vinculos: base.vinculos,
      perfis: base.perfis.filter((p) => p.id !== 201),
      contas: base.contas.filter((c) => c.profile_id !== 201),
    });
    await gravarSnapshotLegado(rig.db, leitura, {
      ...opts,
      snapshotTomadoEm: new Date('2026-12-02T04:00:00Z'),
    });
    const page = await listarResgates(rig.db, { busca: 'Ana', page: 1, pageSize: 10 });
    expect(page.items).toEqual([
      expect.objectContaining({
        legacyProfileId: 201,
        nome: 'Ana Silva',
        status: 'em_revisao',
        registradoCents: 4000,
      }),
    ]);
    const d = await detalhe(201);
    expect(d.motivos).toContain('ausente_no_snapshot_ativo');
    expect(d.podeRegistrar).toBe(false);
  });
});

describe('review findings on #316', () => {
  const um = (profileId: number, extra: Partial<Parameters<typeof pagamentoSintetico>[0]> = {}) =>
    leituraSintetica({
      pagamentos: [
        pagamentoSintetico({
          familia: 'nova',
          id: 1000 + profileId,
          profileId,
          stripeOrderId: `cs_syn_${profileId}`,
          ...extra,
        }),
      ],
      perfis: [perfilSintetico(profileId, `Perfil ${profileId}`)],
      contas: [contaSintetica(profileId)],
    });
  let dia = 10;
  const importar = (leitura: ReturnType<typeof um>) =>
    gravarSnapshotLegado(rig.db, leitura, {
      ...opts,
      snapshotTomadoEm: new Date(`2026-11-${String(dia++).padStart(2, '0')}T03:00:00Z`),
    });

  it('a paid payment moved to another profile in a later snapshot is never offered again', async () => {
    const mesmo = { id: 42, stripeOrderId: 'cs_syn_42' };
    await importar(um(411, mesmo));
    const d = await detalhe(411);
    await registrar(411, d.saldoCents, d.versao);
    await importar(um(412, mesmo));
    const novo = await detalhe(412);
    expect(novo).toMatchObject({ status: 'em_revisao', podeRegistrar: false });
    expect(novo.motivos).toContain('pagamento_reatribuido');
    const antigo = await detalhe(411);
    expect(antigo).toMatchObject({ status: 'em_revisao', podeRegistrar: false });
    expect(antigo.motivos).toContain('pagamento_reatribuido');
  });

  it('a new snapshot invalidates screens opened before it (stale version → CONFLICT)', async () => {
    await importar(um(413));
    const antes = await detalhe(413);
    await importar(um(413, { price: 200, expectedLiquidPayment: 180 }));
    const depois = await detalhe(413);
    expect(depois.versao).toBeGreaterThan(antes.versao);
    expect(depois.saldoCents).toBe(18000);
    await expect(registrar(413, 1000, antes.versao)).rejects.toBeInstanceOf(
      ResgateLegadoConflitoError,
    );
    await expect(registrar(413, 1000, depois.versao)).resolves.toMatchObject({ replay: false });
  });

  it('an import in flight blocks registration, which then fails on the stale version', async () => {
    await importar(um(414));
    const d = await detalhe(414);
    let registro: Promise<unknown> | undefined;
    await rig.db.transaction().execute(async (tx) => {
      // What gravarSnapshotLegado does first: bump every lock row (row locks held to commit).
      await tx
        .updateTable('legado_saldos')
        .set((eb) => ({ versao: eb('versao', '+', 1) }))
        .execute();
      registro = registrar(414, 1000, d.versao).catch((e: unknown) => e);
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(await registro).toBeInstanceOf(ResgateLegadoConflitoError);
    expect((await detalhe(414)).registradoCents).toBe(0);
  });

  it('real import racing a registration never books against a superseded snapshot', async () => {
    await importar(um(415));
    const d = await detalhe(415);
    const [, reg] = await Promise.allSettled([
      importar(um(415, { price: 50, expectedLiquidPayment: 45 })),
      registrar(415, d.saldoCents, d.versao),
    ]);
    const depois = await detalhe(415);
    if (reg.status === 'rejected') {
      expect(reg.reason).toBeInstanceOf(ResgateLegadoConflitoError);
      expect(depois.registradoCents).toBe(0);
    } else {
      // Registration won the lock: it was booked against the old snapshot, and the
      // new (smaller) snapshot now flags the excess for review instead of hiding it.
      expect(depois.registradoCents).toBe(d.saldoCents);
      expect(depois.motivos).toContain('registrado_excede_saldo');
    }
  });

  it('replaying an idempotency key with an edited command is a CONFLICT (registrar and corrigir)', async () => {
    await importar(um(416));
    const d = await detalhe(416);
    const key = randomUUID();
    const base = {
      legacyProfileId: 416,
      valorCents: 1000,
      dataEfetiva: '2026-12-01',
      referenciaBancaria: 'E2E-HASH',
      motivo: 'PIX manual',
      idempotencyKey: key,
      versaoEsperada: d.versao,
    };
    const r = await registrarTransferencia(rig.db, ATOR, base, now);
    for (const editado of [{ motivo: 'outro motivo' }, { dataEfetiva: '2026-11-30' }]) {
      await expect(
        registrarTransferencia(rig.db, ATOR, { ...base, ...editado }, now),
      ).rejects.toBeInstanceOf(ResgateLegadoConflitoError);
    }
    await expect(
      registrarTransferencia(rig.db, 'outra@example.test', base, now),
    ).rejects.toBeInstanceOf(ResgateLegadoConflitoError);

    const d2 = await detalhe(416);
    const ckey = randomUUID();
    const corr = {
      baixaId: r.id,
      motivo: 'valor errado',
      idempotencyKey: ckey,
      versaoEsperada: d2.versao,
      novo: { valorCents: 900, dataEfetiva: '2026-12-01', referenciaBancaria: 'E2E-HASH' },
    };
    await corrigirRegistro(rig.db, ATOR, corr, now);
    await expect(corrigirRegistro(rig.db, ATOR, corr, now)).resolves.toMatchObject({
      replay: true,
    });
    await expect(
      corrigirRegistro(rig.db, ATOR, { ...corr, novo: { ...corr.novo, valorCents: 800 } }, now),
    ).rejects.toBeInstanceOf(ResgateLegadoConflitoError);
    expect((await detalhe(416)).registradoCents).toBe(900);
  });
});

describe('baixas booked on an older snapshot (reconciliation)', () => {
  let dia = 1;
  const importar = (
    profileId: number,
    extra: Partial<Parameters<typeof leituraSintetica>[0]> = {},
    nome = 'Nome',
  ) =>
    gravarSnapshotLegado(
      rig.db,
      leituraSintetica({
        pagamentos: [pagamentoSintetico({ familia: 'nova', id: 2000 + profileId, profileId })],
        perfis: [perfilSintetico(profileId, nome)],
        contas: [contaSintetica(profileId)],
        ...extra,
      }),
      {
        ...opts,
        snapshotTomadoEm: new Date(`2026-10-${String(dia++).padStart(2, '0')}T03:00:00Z`),
      },
    );
  const pg = (id: number, profileId: number) =>
    pagamentoSintetico({ familia: 'nova', id, profileId });

  it('a financial change after a baixa fails closed instead of netting it against other money', async () => {
    // S1: one available payment; full manual baixa. S2: that payment shows as transferred
    // by the 1.0 itself AND a new unpaid payment appears — same transfer may now be counted twice.
    await importar(71);
    const d = await detalhe(71);
    await registrar(71, d.saldoCents, d.versao);
    await importar(71, {
      pagamentos: [pg(2071, 71), pg(3071, 71)],
      pedidos: [
        pedidoSintetico({
          familia: 'nova',
          id: 2071,
          profileId: 71,
          amount: 9000,
          status: 'transferred',
        }),
      ],
      vinculos: [{ familia: 'nova', pedidoId: 2071, pagamentoId: 2071 }],
    });
    const depois = await detalhe(71);
    expect(depois).toMatchObject({ status: 'em_revisao', podeRegistrar: false });
    expect(depois.motivos).toContain('snapshot_mudou_apos_registro');
    // The newly owed payment is visible, not hidden behind the old baixa.
    expect(depois.pagamentos.map((p) => [p.legacyId, p.classe])).toEqual(
      expect.arrayContaining([[3071, 'disponivel_nao_solicitado']]),
    );
  });

  it('a change that HIDES money after a baixa (payment disappears) also fails closed', async () => {
    await importar(72, { pagamentos: [pg(2072, 72), pg(3072, 72)] });
    const d = await detalhe(72);
    await registrar(72, 1000, d.versao);
    await importar(72); // only 2072 left
    expect((await detalhe(72)).motivos).toContain('snapshot_mudou_apos_registro');
  });

  it('name/bank-only changes do not block', async () => {
    await importar(73);
    const d = await detalhe(73);
    await registrar(73, 1000, d.versao);
    await importar(73, { contas: [{ ...contaSintetica(73), conta: '99999' }] }, 'Nome Novo');
    const depois = await detalhe(73);
    expect(depois).toMatchObject({ podeRegistrar: true, nome: 'Nome Novo' });
    expect(depois.motivos).toEqual([]);
  });

  it('reconciliation: reversing the old baixa and re-registering on the active snapshot clears the review', async () => {
    await importar(74);
    const d = await detalhe(74);
    const r = await registrar(74, 5000, d.versao);
    await importar(74, { pagamentos: [pg(2074, 74), pg(3074, 74)] });
    const bloqueado = await detalhe(74);
    expect(bloqueado.status).toBe('em_revisao');
    await corrigirRegistro(
      rig.db,
      ATOR,
      {
        baixaId: r.id,
        motivo: 'Reconciliação com o snapshot novo',
        idempotencyKey: randomUUID(),
        versaoEsperada: bloqueado.versao,
        novo: { valorCents: 5000, dataEfetiva: '2026-12-01', referenciaBancaria: 'E2E-REC' },
      },
      now,
    );
    const ok = await detalhe(74);
    expect(ok).toMatchObject({
      podeRegistrar: true,
      registradoCents: 5000,
      saldoCents: 18000 - 5000,
    });
    expect(ok.motivos).toEqual([]);
  });

  it('a baixa that was fully reversed does not keep the profile in review', async () => {
    await importar(75);
    const d = await detalhe(75);
    const r = await registrar(75, 1000, d.versao);
    const d2 = await detalhe(75);
    await corrigirRegistro(
      rig.db,
      ATOR,
      {
        baixaId: r.id,
        motivo: 'registrado por engano',
        idempotencyKey: randomUUID(),
        versaoEsperada: d2.versao,
      },
      now,
    );
    await importar(75, { pagamentos: [pg(2075, 75), pg(3075, 75)] });
    expect(await detalhe(75)).toMatchObject({ podeRegistrar: true, registradoCents: 0 });
  });
});
