import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ServerDeps } from '../../apps/eunenem-server/server/auth/setup.js';
import { gravarSnapshotLegado } from '../../apps/eunenem-server/server/legado-resgates/importar.js';
import type { TrpcContext } from '../../apps/eunenem-server/server/trpc/context.js';
import { appRouter } from '../../apps/eunenem-server/server/trpc/router.js';
import { ADMIN_TEST_EMAIL, adminAuthOverrides } from '../helpers/admin-auth.js';
import {
  contaSintetica,
  leituraSintetica,
  pagamentoSintetico,
  perfilSintetico,
} from '../helpers/legado-read-model-seed.js';
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.js';

let rig: TestDatabase;
const NOW = new Date('2026-12-02T15:00:00Z');

beforeAll(async () => {
  rig = await createTestDatabase({ isolated: true });
  await gravarSnapshotLegado(
    rig.db,
    leituraSintetica({
      pagamentos: [
        pagamentoSintetico({ familia: 'nova', id: 1, profileId: 301 }),
        // Refunded only: no saldo (outside the default "com saldo" view).
        pagamentoSintetico({ familia: 'nova', id: 2, profileId: 302, paymentStatus: 6 }),
      ],
      perfis: [perfilSintetico(301, 'Flora Nunes'), perfilSintetico(302, 'Gina Prado')],
      contas: [contaSintetica(301)],
    }),
    {
      origem: 'fixture-sintetica',
      snapshotTomadoEm: new Date('2026-12-01T03:00:00Z'),
      ator: 'test',
    },
  );
}, 120_000);
afterAll(async () => {
  await rig?.teardown();
});

function caller(opts: { sessao?: boolean; allowlist?: string[] } = {}) {
  const auth = adminAuthOverrides();
  const deps = {
    ...auth.depsOverrides,
    ...(opts.allowlist ? { adminAllowedEmails: new Set(opts.allowlist) } : {}),
    db: rig.db,
    clock: () => NOW,
  } as unknown as ServerDeps;
  const ctx: TrpcContext = {
    deps,
    headers: opts.sessao === false ? new Headers() : auth.headers,
    resHeaders: new Headers(),
  };
  return appRouter.createCaller(ctx);
}

const registro = (versaoEsperada: number) => ({
  legacyProfileId: 301,
  valorCents: 1000,
  dataEfetiva: '2026-12-01',
  referenciaBancaria: 'E2E-ROUTER',
  motivo: 'PIX manual',
  idempotencyKey: randomUUID(),
  versaoEsperada,
});

describe('admin.usuarios.legado.resgates — access', () => {
  it('anonymous → 401 and non-admin → 403 on every procedure, read and write', async () => {
    for (const [c, code] of [
      [caller({ sessao: false }), 'UNAUTHORIZED'],
      [caller({ allowlist: ['someone-else@example.com'] }), 'FORBIDDEN'],
    ] as const) {
      const r = c.admin.usuarios.legado.resgates;
      await expect(r.listar({ page: 1, pageSize: 10 })).rejects.toMatchObject({ code });
      await expect(r.detalhe({ legacyProfileId: 301 })).rejects.toMatchObject({ code });
      await expect(r.registrar(registro(0))).rejects.toMatchObject({ code });
      await expect(
        r.corrigir({
          baixaId: randomUUID(),
          motivo: 'x',
          idempotencyKey: randomUUID(),
          versaoEsperada: 0,
        }),
      ).rejects.toMatchObject({ code });
    }
    // Nothing was written by the rejected calls.
    const n = await rig.db
      .selectFrom('legado_baixas')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirst();
    expect(Number(n?.n)).toBe(0);
  });
});

describe('admin.usuarios.legado.resgates — admin flow', () => {
  it('lists, registers with the session actor, maps errors to HTTP codes, corrects', async () => {
    const r = caller().admin.usuarios.legado.resgates;
    const page = await r.listar({ busca: 'flora', page: 1, pageSize: 10 });
    expect(page.items).toEqual([
      expect.objectContaining({ legacyProfileId: 301, saldoCents: 9000 }),
    ]);

    const d0 = await r.detalhe({ legacyProfileId: 301 });
    const ok = await r.registrar(registro(d0.versao));
    expect(ok.replay).toBe(false);
    const d1 = await r.detalhe({ legacyProfileId: 301 });
    expect(d1.historico[0]).toMatchObject({ ator: ADMIN_TEST_EMAIL, valorCents: 1000 });

    await expect(r.registrar(registro(d0.versao))).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      r.registrar({ ...registro(d1.versao), valorCents: 1_000_000 }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(r.detalhe({ legacyProfileId: 999_999 })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    const c = await r.corrigir({
      baixaId: ok.id,
      motivo: 'Registrado no perfil errado',
      idempotencyKey: randomUUID(),
      versaoEsperada: d1.versao,
    });
    expect(c.novoId).toBeNull();
    expect((await r.detalhe({ legacyProfileId: 301 })).registradoCents).toBe(0);
  });

  it('comSaldo (the default view) lists only saldo > 0 and reports its count (aperture-vi6zx)', async () => {
    const r = caller().admin.usuarios.legado.resgates;
    const todos = await r.listar({ page: 1, pageSize: 100 });
    const comSaldo = await r.listar({ comSaldo: true, page: 1, pageSize: 100 });
    const esperado = todos.items.filter((i) => i.saldoCents > 0);
    expect(esperado.length).toBeGreaterThan(0);
    expect(esperado.length).toBeLessThan(todos.items.length);
    expect(comSaldo.items).toEqual(esperado);
    expect(comSaldo.totalCount).toBe(esperado.length);
    expect(comSaldo.comSaldoCount).toBe(esperado.length);
    expect(todos.comSaldoCount).toBe(esperado.length);
    expect(comSaldo.counts).toEqual(todos.counts);
    expect(comSaldo.totais).toEqual(todos.totais);
  });
});
