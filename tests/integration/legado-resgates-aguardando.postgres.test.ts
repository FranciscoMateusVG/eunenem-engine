/**
 * aperture-2ttnw — reimport that brings gifts/e-mails and applies the
 * "aguardando liberação" rule on top of a live read model with manual baixas.
 * Synthetic data only.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  detalharResgate,
  listarResgates,
  ResgateLegadoInvalidoError,
  registrarTransferencia,
} from '../../apps/eunenem-server/server/legado-resgates/admin.js';
import type { PagamentoLegado } from '../../apps/eunenem-server/server/legado-resgates/classificar.js';
import { gravarSnapshotLegado } from '../../apps/eunenem-server/server/legado-resgates/importar.js';
import {
  contaSintetica,
  leituraSintetica,
  pagamentoSintetico,
  perfilSintetico,
} from '../helpers/legado-read-model-seed.js';
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.js';

let rig: TestDatabase;
const now = new Date('2026-12-04T15:00:00Z');
const opts = {
  origem: 'fixture-sintetica',
  snapshotTomadoEm: new Date('2026-12-01T03:00:00Z'),
  ator: 'test',
};
const RECENTE = '2026-09-01 10:00:00';
const ANTIGO = '2022-05-01 10:00:00';

/** `comPresentes` = the same money, plus the gift/e-mail fields the new importer reads. */
function leitura(comPresentes: boolean) {
  const extra = (p: PagamentoLegado): PagamentoLegado =>
    comPresentes ? { ...p, presente: `Presente ${p.id}`, presenteador: `Quem deu ${p.id}` } : p;
  return leituraSintetica({
    pagamentos: [
      pagamentoSintetico({ familia: 'nova', id: 1, profileId: 301 }),
      pagamentoSintetico({ familia: 'nova', id: 2, profileId: 302 }),
      pagamentoSintetico({
        familia: 'nova',
        id: 3,
        profileId: 302,
        paymentStatus: 2,
        criadoEm: RECENTE,
      }),
      pagamentoSintetico({
        familia: 'nova',
        id: 4,
        profileId: 303,
        paymentStatus: 2,
        criadoEm: RECENTE,
      }),
      pagamentoSintetico({
        familia: 'antiga',
        id: 5,
        profileId: 303,
        paymentStatus: 2,
        criadoEm: ANTIGO,
        expectedLiquidPayment: 18,
        price: 20,
      }),
      pagamentoSintetico({
        familia: 'nova',
        id: 6,
        profileId: 304,
        paymentStatus: 2,
        criadoEm: ANTIGO,
      }),
      // Counted by date, but the legacy already paid part of it.
      pagamentoSintetico({
        familia: 'antiga',
        id: 7,
        profileId: 305,
        paymentStatus: 2,
        criadoEm: RECENTE,
        amountPaid: 5000,
      }),
    ].map(extra),
    perfis: [301, 302, 303, 304, 305].map((id) =>
      perfilSintetico(id, `Perfil ${id}`, comPresentes ? `perfil${id}@example.test` : null),
    ),
    contas: [301, 302, 303, 304, 305].map(contaSintetica),
  });
}

beforeAll(async () => {
  rig = await createTestDatabase({ isolated: true });
  // What prod has today: no gifts/e-mails, awaiting release never counted.
  await gravarSnapshotLegado(rig.db, leitura(false), {
    ...opts,
    regraAguardando: { contarNoSaldoDesde: null },
  });
  for (const id of [301, 302]) {
    const d = await detalharResgate(rig.db, id);
    await registrarTransferencia(
      rig.db,
      'operador@example.test',
      {
        legacyProfileId: id,
        valorCents: 4000,
        dataEfetiva: '2026-12-02',
        referenciaBancaria: `PIX-${id}`,
        motivo: 'PIX manual',
        idempotencyKey: randomUUID(),
        versaoEsperada: d?.versao ?? -1,
      },
      now,
    );
  }
  const r = await gravarSnapshotLegado(rig.db, leitura(true), opts);
  expect(r.jaImportado).toBe(false);
}, 120_000);
afterAll(async () => {
  await rig?.teardown();
});

async function detalhe(id: number) {
  const d = await detalharResgate(rig.db, id);
  if (!d) throw new Error(`profile ${id} not found`);
  return d;
}

describe('reimport with gifts, e-mails and the awaiting-release rule', () => {
  it('a profile whose money did not change keeps its baixa and is NOT sent to reconciliation', async () => {
    const d = await detalhe(301);
    expect(d).toMatchObject({
      status: 'disponivel_nao_solicitado',
      motivos: [],
      saldoOriginalCents: 9000,
      registradoCents: 4000,
      saldoCents: 5000,
      email: 'perfil301@example.test',
      aguardandoLiberacaoCents: 0,
      aguardandoLiberacaoAntigoCents: 0,
    });
    expect(d.pagamentos[0]).toMatchObject({ presente: 'Presente 1', presenteador: 'Quem deu 1' });
  });

  it('a profile with a baixa that gains counted awaiting-release money goes to reconciliation', async () => {
    const d = await detalhe(302);
    expect(d).toMatchObject({
      status: 'em_revisao',
      saldoOriginalCents: 18000,
      registradoCents: 4000,
      podeRegistrar: false,
    });
    expect(d.motivos).toContain('snapshot_mudou_apos_registro');
  });

  it('counts 2026 awaiting release into the balance and shows the older one apart', async () => {
    const d = await detalhe(303);
    expect(d).toMatchObject({
      status: 'disponivel_nao_solicitado',
      saldoOriginalCents: 9000,
      saldoCents: 9000,
      aguardandoLiberacaoCents: 9000,
      aguardandoLiberacaoAntigoCents: 1800,
      brutoCents: 10000,
      podeRegistrar: true,
    });
    expect(d.pagamentos.map((p) => [p.legacyId, p.classe, p.aguardandoContado])).toEqual([
      [5, 'aguardando_liberacao', false],
      [4, 'aguardando_liberacao', true],
    ]);
    const old = await detalhe(304);
    expect(old).toMatchObject({
      status: 'sem_saldo',
      saldoCents: 0,
      aguardandoLiberacaoAntigoCents: 9000,
    });
  });

  it('a counted payment already partly paid by the legacy is quarantined and cannot be registered', async () => {
    const d = await detalhe(305);
    expect(d).toMatchObject({
      status: 'em_revisao',
      podeRegistrar: false,
      saldoCents: 0,
      aguardandoLiberacaoCents: 0,
    });
    expect(d.motivos).toContain('pago_parcial');
    await expect(
      registrarTransferencia(
        rig.db,
        'operador@example.test',
        {
          legacyProfileId: 305,
          valorCents: 100,
          dataEfetiva: '2026-12-02',
          referenciaBancaria: 'PIX-305',
          motivo: 'PIX manual',
          idempotencyKey: randomUUID(),
          versaoEsperada: d.versao,
        },
        now,
      ),
    ).rejects.toBeInstanceOf(ResgateLegadoInvalidoError);
  });

  it('the "com saldo" list picks up profiles whose balance is only awaiting release', async () => {
    const page = await listarResgates(rig.db, { comSaldo: true, page: 1, pageSize: 50 });
    expect(page.items.map((i) => i.legacyProfileId)).toEqual([301, 302, 303]);
  });
});
