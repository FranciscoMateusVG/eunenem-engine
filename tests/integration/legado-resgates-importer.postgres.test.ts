import { MySqlContainer, type StartedMySqlContainer } from '@testcontainers/mysql';
import { sql } from 'kysely';
import mysql from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  importarSnapshotLegado,
  verificarParidade,
} from '../../apps/eunenem-server/server/legado-resgates/importar.js';
import { SALDO_ESPERADO, seedLegadoMysql } from '../helpers/legado-mysql-fixture.js';
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.js';

let rig: TestDatabase;
let container: StartedMySqlContainer;
let conn: mysql.Connection;

beforeAll(async () => {
  // Isolated PG: the "active snapshot" is global, so share nothing with other suites.
  [rig, container] = await Promise.all([
    createTestDatabase({ isolated: true }),
    new MySqlContainer('mysql:8.0').start(),
  ]);
  // Local throwaway container only: let the driver fetch the server key for caching_sha2_password.
  conn = await mysql.createConnection({
    host: container.getHost(),
    port: container.getPort(),
    user: container.getUsername(),
    password: container.getUserPassword(),
    database: container.getDatabase(),
    allowPublicKeyRetrieval: true,
  });
  await seedLegadoMysql(conn);
}, 180_000);
afterAll(async () => {
  await conn?.end();
  await rig?.teardown();
  await container?.stop();
});

const opts = {
  origem: 'fixture-sintetica',
  snapshotTomadoEm: new Date('2026-12-01T03:00:00Z'),
  ator: 'test-runner',
};

describe('importer: real MySQL → real Postgres', () => {
  let snapshotId: string;

  it('imports both families with original values and per-profile balances', async () => {
    const r = await importarSnapshotLegado(rig.db, conn, opts);
    expect(r.jaImportado).toBe(false);
    snapshotId = r.snapshotId;

    const pagamentos = await sql<{ familia: string; n: number }>`
      SELECT familia, count(*)::int AS n FROM legado_pagamentos WHERE snapshot_id = ${snapshotId} GROUP BY familia ORDER BY familia
    `.execute(rig.db);
    expect(pagamentos.rows).toEqual([
      { familia: 'antiga', n: 6 },
      { familia: 'nova', n: 11 },
    ]);
    const pedidos = await sql<{
      n: number;
    }>`SELECT count(*)::int AS n FROM legado_pedidos WHERE snapshot_id = ${snapshotId}`.execute(
      rig.db,
    );
    expect(pedidos.rows[0]?.n).toBe(8);

    // Original float/int values preserved verbatim (38.79 stays 38.79; −1 sentinel kept).
    const original = await sql<{
      price: number;
      amount_paid: number;
      gateway_fixed_fee: number;
      criado_em: Date;
    }>`
      SELECT price, amount_paid, gateway_fixed_fee, criado_em FROM legado_pagamentos
      WHERE snapshot_id = ${snapshotId} AND familia = 'antiga' AND legacy_id = 2
    `.execute(rig.db);
    expect(original.rows[0]).toMatchObject({
      price: 38.79,
      amount_paid: -1,
      gateway_fixed_fee: -1,
    });

    const ben = await sql<{
      legacy_profile_id: number;
      saldo: string;
      em_revisao: boolean;
      tem_conta_bancaria: boolean;
    }>`
      SELECT legacy_profile_id, saldo_original_cents::text AS saldo, em_revisao, tem_conta_bancaria
      FROM legado_beneficiarios WHERE snapshot_id = ${snapshotId} ORDER BY legacy_profile_id
    `.execute(rig.db);
    expect(
      Object.fromEntries(
        ben.rows.map((b) => [
          b.legacy_profile_id,
          { saldo: Number(b.saldo), emRevisao: b.em_revisao },
        ]),
      ),
    ).toEqual(SALDO_ESPERADO);
    // Missing bank data does not block (108 has no account, not under review).
    expect(ben.rows.find((b) => b.legacy_profile_id === 108)).toMatchObject({
      tem_conta_bancaria: false,
      em_revisao: false,
    });

    const saldos = await sql<{ n: number }>`SELECT count(*)::int AS n FROM legado_saldos`.execute(
      rig.db,
    );
    expect(saldos.rows[0]?.n).toBe(10);
  });

  it('manifest holds aggregates only (no PII) and matches the source', async () => {
    const m = await sql<{ manifest: Record<string, unknown> }>`
      SELECT manifest FROM legado_snapshots WHERE id = ${snapshotId}
    `.execute(rig.db);
    const manifest = m.rows[0]?.manifest;
    const text = JSON.stringify(manifest);
    expect(text).not.toMatch(/Titular|Bebê|00000000|@|Joana|Rita|Fralda|Carrinho/);
    expect(manifest).toMatchObject({
      tabelas: {
        wishlist_payments: 6,
        withdraw_requests: 5,
        withdraw_request_items: 6,
        new_wishlist_payments: 11,
        new_withdraw_requests: 3,
      },
    });
  });

  it('brings the gift (item + giver) per payment and the login e-mail per beneficiary (aperture-2ttnw)', async () => {
    const pg = await sql<{
      familia: string;
      legacy_id: number;
      presente: string | null;
      presenteador: string | null;
    }>`
      SELECT familia, legacy_id, presente, presenteador FROM legado_pagamentos
      WHERE snapshot_id = ${snapshotId} AND (familia, legacy_id) IN (('antiga', 1), ('antiga', 2), ('antiga', 3), ('nova', 1), ('nova', 2))
      ORDER BY familia, legacy_id
    `.execute(rig.db);
    expect(pg.rows).toEqual([
      {
        familia: 'antiga',
        legacy_id: 1,
        presente: 'Carrinho de passeio',
        presenteador: 'Tia Joana',
      },
      // Through list_products; a blank giver name is stored as null.
      { familia: 'antiga', legacy_id: 2, presente: 'Banheira dobrável', presenteador: null },
      // The products JSON wins over the product row.
      { familia: 'antiga', legacy_id: 3, presente: 'Kit berço', presenteador: null },
      { familia: 'nova', legacy_id: 1, presente: 'Fralda P ×2 + Body', presenteador: 'Vovó Rita' },
      { familia: 'nova', legacy_id: 2, presente: null, presenteador: null },
    ]);
    const emails = await sql<{ legacy_profile_id: number; email: string | null }>`
      SELECT legacy_profile_id, email FROM legado_beneficiarios
      WHERE snapshot_id = ${snapshotId} AND legacy_profile_id IN (101, 102, 108) ORDER BY legacy_profile_id
    `.execute(rig.db);
    expect(emails.rows).toEqual([
      { legacy_profile_id: 101, email: 'Mae.Alfa@Example.TEST' },
      { legacy_profile_id: 102, email: 'mae102@example.test' },
      { legacy_profile_id: 108, email: null },
    ]);
  });

  it('awaiting release: 2026 counts into the balance, older is stored apart and not counted', async () => {
    const b = await sql<{ saldo: string; contado: string; antigo: string; bruto: string }>`
      SELECT saldo_original_cents::text AS saldo, aguardando_liberacao_cents::text AS contado,
        aguardando_liberacao_antigo_cents::text AS antigo, bruto_cents::text AS bruto
      FROM legado_beneficiarios WHERE snapshot_id = ${snapshotId} AND legacy_profile_id = 104
    `.execute(rig.db);
    expect(b.rows[0]).toEqual({ saldo: '900', contado: '900', antigo: '1800', bruto: '1000' });
    const p = await sql<{ legacy_id: number; aguardando_contado: boolean }>`
      SELECT legacy_id, aguardando_contado FROM legado_pagamentos
      WHERE snapshot_id = ${snapshotId} AND legacy_profile_id = 104 AND payment_status = 2 ORDER BY legacy_id
    `.execute(rig.db);
    expect(p.rows).toEqual([
      { legacy_id: 5, aguardando_contado: true },
      { legacy_id: 12, aguardando_contado: false },
    ]);
    const m = await sql<{ manifest: Record<string, Record<string, unknown>> }>`
      SELECT manifest FROM legado_snapshots WHERE id = ${snapshotId}
    `.execute(rig.db);
    expect(m.rows[0]?.manifest.beneficiarios).toMatchObject({
      comEmail: 9,
      aguardandoLiberacao: 900,
      aguardandoLiberacaoAntigo: 1800,
    });
    expect(m.rows[0]?.manifest.pagamentosAguardandoContados).toBe(1);
  });

  it('re-running the same snapshot is a no-op (idempotent)', async () => {
    const again = await importarSnapshotLegado(rig.db, conn, opts);
    expect(again).toMatchObject({ jaImportado: true, snapshotId });
    const n = await sql<{ n: number }>`SELECT count(*)::int AS n FROM legado_snapshots`.execute(
      rig.db,
    );
    expect(n.rows[0]?.n).toBe(1);
    const p = await sql<{ n: number }>`SELECT count(*)::int AS n FROM legado_pagamentos`.execute(
      rig.db,
    );
    expect(p.rows[0]?.n).toBe(17);
  });

  it('a changed source produces a new snapshot; lock rows are kept', async () => {
    await conn.query(
      `INSERT INTO new_wishlist_payments (id, date_created, eunenem_fee, expectedLiquidPayment, payment_status, payment_type, price, profile_id)
       VALUES (11, '2025-04-01 10:00:00', 1, 9, 4, 'pix', 10, 101)`,
    );
    const r = await importarSnapshotLegado(rig.db, conn, opts);
    expect(r.jaImportado).toBe(false);
    expect(r.snapshotId).not.toBe(snapshotId);
    const ben = await sql<{ saldo: string }>`
      SELECT saldo_original_cents::text AS saldo FROM legado_beneficiarios WHERE snapshot_id = ${r.snapshotId} AND legacy_profile_id = 101
    `.execute(rig.db);
    expect(Number(ben.rows[0]?.saldo)).toBe(2700 + 4500 + 900);
    const saldos = await sql<{ n: number }>`SELECT count(*)::int AS n FROM legado_saldos`.execute(
      rig.db,
    );
    expect(saldos.rows[0]?.n).toBe(10);
    await conn.query('DELETE FROM new_wishlist_payments WHERE id = 11');
  });

  it('flipping the awaiting-release rule reclassifies the same source; flipping back reactivates', async () => {
    const nunca = await importarSnapshotLegado(rig.db, conn, {
      ...opts,
      regraAguardando: { contarNoSaldoDesde: null },
    });
    expect(nunca.jaImportado).toBe(false);
    const saldo104 = async () =>
      (
        await sql<{ saldo: string; snapshot_id: string }>`
          SELECT b.saldo_original_cents::text AS saldo, b.snapshot_id FROM legado_beneficiarios b
          WHERE b.legacy_profile_id = 104
            AND b.snapshot_id = (SELECT id FROM legado_snapshots ORDER BY importado_em DESC, id DESC LIMIT 1)
        `.execute(rig.db)
      ).rows[0];
    expect(await saldo104()).toEqual({ saldo: '0', snapshot_id: nunca.snapshotId });

    const versaoAntes = (
      await sql<{
        v: number;
      }>`SELECT versao AS v FROM legado_saldos WHERE legacy_profile_id = 104`.execute(rig.db)
    ).rows[0]?.v;
    const devolta = await importarSnapshotLegado(rig.db, conn, opts);
    expect(devolta).toMatchObject({ jaImportado: true, snapshotId });
    // Same rows + same rules as an older snapshot ⇒ that snapshot becomes active again (stale screens conflict).
    expect(await saldo104()).toEqual({ saldo: '900', snapshot_id: snapshotId });
    const versaoDepois = (
      await sql<{
        v: number;
      }>`SELECT versao AS v FROM legado_saldos WHERE legacy_profile_id = 104`.execute(rig.db)
    ).rows[0]?.v;
    expect(versaoDepois).toBe((versaoAntes ?? 0) + 1);
    // Already active ⇒ a true no-op.
    await importarSnapshotLegado(rig.db, conn, opts);
    expect(
      (
        await sql<{
          v: number;
        }>`SELECT versao AS v FROM legado_saldos WHERE legacy_profile_id = 104`.execute(rig.db)
      ).rows[0]?.v,
    ).toBe(versaoDepois);
  });

  it('parity check rejects a manifest that does not match what landed in PG', async () => {
    const r = await importarSnapshotLegado(rig.db, conn, opts);
    expect(r.jaImportado).toBe(true);
    await expect(verificarParidade(rig.db, r.snapshotId, r.manifest)).resolves.toBeUndefined();
    const adulterado = {
      ...r.manifest,
      tabelas: {
        ...r.manifest.tabelas,
        withdraw_requests: r.manifest.tabelas.withdraw_requests + 1,
      },
      beneficiarios: {
        ...r.manifest.beneficiarios,
        saldoOriginal: r.manifest.beneficiarios.saldoOriginal + 1,
        aguardandoLiberacao: r.manifest.beneficiarios.aguardandoLiberacao + 1,
        comEmail: r.manifest.beneficiarios.comEmail - 1,
      },
    };
    await expect(verificarParidade(rig.db, r.snapshotId, adulterado)).rejects.toThrow(
      /withdraw_requests: esperado 6, obtido 5.*saldoOriginal.*comEmail.*aguardandoLiberacao: esperado 901/,
    );
  });

  it('writes an append-only audit row per import', async () => {
    const a = await sql<{ acao: string; detalhes: unknown }>`
      SELECT acao, detalhes FROM legado_auditoria WHERE acao = 'importar_snapshot' ORDER BY id
    `.execute(rig.db);
    // first import, changed source, rule flip, reactivation.
    expect(a.rows.map((r) => r.acao)).toHaveLength(3);
    const reativ = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM legado_auditoria WHERE acao = 'reativar_snapshot'
    `.execute(rig.db);
    expect(reativ.rows[0]?.n).toBe(1);
    await expect(sql`DELETE FROM legado_auditoria`.execute(rig.db)).rejects.toThrow(/append-only/);
  });
});
