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

/**
 * Legacy MySQL text holds NUL (0x00) bytes; Postgres `text` cannot store them
 * (SQLSTATE 22021 rolled back the staging reimport). The importer strips them.
 */
let rig: TestDatabase;
let container: StartedMySqlContainer;
let conn: mysql.Connection;

beforeAll(async () => {
  [rig, container] = await Promise.all([
    createTestDatabase({ isolated: true }),
    new MySqlContainer('mysql:8.0').start(),
  ]);
  conn = await mysql.createConnection({
    host: container.getHost(),
    port: container.getPort(),
    user: container.getUsername(),
    password: container.getUserPassword(),
    database: container.getDatabase(),
    allowPublicKeyRetrieval: true,
  });
  await seedLegadoMysql(conn);
  const NUL = 'CHAR(0 USING utf8mb4)';
  for (const q of [
    // Payer names (presenteador): embedded, and NUL-only (⇒ blank ⇒ null).
    `UPDATE wishlist_payments SET name = CONCAT('Tia', ${NUL}, ' Joana', ${NUL}) WHERE id = 1`,
    `UPDATE wishlist_payments SET name = CONCAT(${NUL}, ' ') WHERE id = 2`,
    // Product names: the products row and an escaped NUL inside the products JSON.
    `UPDATE products SET what = CONCAT('Banheira', ${NUL}, ' dobrável') WHERE id = 72`,
    `UPDATE new_wishlist_payments SET name = CONCAT('Vovó', ${NUL}, ' Rita'),
      products = '[{"productId":"9","quantity":2,"name":"Fralda\\\\u0000 P"},{"productId":"10","quantity":1,"name":"Body"}]'
      WHERE id = 1`,
    // Login e-mail (users.username), profile names, bank account text.
    `UPDATE users SET username = CONCAT('mae102', ${NUL}, '@example.test') WHERE id = 1002`,
    `UPDATE profiles SET name = CONCAT('Bebê', ${NUL}, ' Gama'), parent_name = CONCAT('M', ${NUL}, 'ãe') WHERE id = 103`,
    `UPDATE bank_accounts SET legal_name = CONCAT('Titular', ${NUL}, ' 104'), document_number = CONCAT('0000000000', ${NUL}, '4')
      WHERE profile_id_fk = 104`,
  ]) {
    await conn.query(q);
  }
  // Guard: the fixture really carries NUL bytes into the source.
  const [r] = await conn.query<mysql.RowDataPacket[]>(
    `SELECT name FROM wishlist_payments WHERE id = 1`,
  );
  expect(String(r[0]?.name)).toContain('\u0000');
}, 180_000);
afterAll(async () => {
  await conn?.end();
  await rig?.teardown();
  await container?.stop();
});

const opts = {
  origem: 'fixture-sintetica-nul',
  snapshotTomadoEm: new Date('2026-12-04T03:00:00Z'),
  ator: 'test-runner',
};

describe('importer: legacy text with NUL bytes (real MySQL → real Postgres)', () => {
  let snapshotId: string;

  it('imports, storing the text without NUL; money untouched', async () => {
    const r = await importarSnapshotLegado(rig.db, conn, opts);
    expect(r.jaImportado).toBe(false);
    snapshotId = r.snapshotId;

    const pag = await sql<{
      familia: string;
      legacy_id: number;
      presente: string | null;
      presenteador: string | null;
    }>`
      SELECT familia, legacy_id, presente, presenteador FROM legado_pagamentos
      WHERE snapshot_id = ${snapshotId} AND (familia, legacy_id) IN (('antiga', 1), ('antiga', 2), ('nova', 1))
      ORDER BY familia, legacy_id
    `.execute(rig.db);
    expect(pag.rows).toEqual([
      {
        familia: 'antiga',
        legacy_id: 1,
        presente: 'Carrinho de passeio',
        presenteador: 'Tia Joana',
      },
      { familia: 'antiga', legacy_id: 2, presente: 'Banheira dobrável', presenteador: null },
      { familia: 'nova', legacy_id: 1, presente: 'Fralda P ×2 + Body', presenteador: 'Vovó Rita' },
    ]);

    const ben = await sql<{
      legacy_profile_id: number;
      nome: string | null;
      nome_responsavel: string | null;
      email: string | null;
      titular: string | null;
      documento: string | null;
    }>`
      SELECT legacy_profile_id, nome, nome_responsavel, email, titular, documento FROM legado_beneficiarios
      WHERE snapshot_id = ${snapshotId} AND legacy_profile_id IN (102, 103, 104) ORDER BY legacy_profile_id
    `.execute(rig.db);
    expect(ben.rows).toEqual([
      expect.objectContaining({ legacy_profile_id: 102, email: 'mae102@example.test' }),
      expect.objectContaining({
        legacy_profile_id: 103,
        nome: 'Bebê Gama',
        nome_responsavel: 'Mãe Gama',
      }),
      expect.objectContaining({
        legacy_profile_id: 104,
        titular: 'Titular 104',
        documento: '00000000004',
      }),
    ]);

    // Money semantics unchanged by text sanitizing.
    const saldos = await sql<{ legacy_profile_id: number; saldo: string; em_revisao: boolean }>`
      SELECT legacy_profile_id, saldo_original_cents::text AS saldo, em_revisao
      FROM legado_beneficiarios WHERE snapshot_id = ${snapshotId} ORDER BY legacy_profile_id
    `.execute(rig.db);
    expect(
      Object.fromEntries(
        saldos.rows.map((b) => [
          b.legacy_profile_id,
          { saldo: Number(b.saldo), emRevisao: b.em_revisao },
        ]),
      ),
    ).toEqual(SALDO_ESPERADO);
  });

  it('parity holds over what landed in Postgres', async () => {
    const r = await importarSnapshotLegado(rig.db, conn, opts);
    await expect(verificarParidade(rig.db, r.snapshotId, r.manifest)).resolves.toBeUndefined();
    expect(r.manifest.beneficiarios.comEmail).toBe(9);
  });

  it('re-running the same NUL-bearing source is a no-op (hash over sanitized values is stable)', async () => {
    const again = await importarSnapshotLegado(rig.db, conn, opts);
    expect(again).toMatchObject({ jaImportado: true, snapshotId });
    const n = await sql<{ n: number }>`SELECT count(*)::int AS n FROM legado_snapshots`.execute(
      rig.db,
    );
    expect(n.rows[0]?.n).toBe(1);
  });
});
