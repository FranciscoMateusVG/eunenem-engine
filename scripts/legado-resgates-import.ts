/**
 * Resgates 1.0 — importa um snapshot do MySQL legado para o read model no
 * Postgres do Engine (aperture-gjx7j). Idempotente: o mesmo snapshot com as
 * mesmas regras de classificação não faz nada (se ele não for o ativo, volta a
 * ser — aperture-2ttnw); regra trocada em classificar.ts ⇒ novo snapshot.
 * Só LÊ o MySQL (transação READ ONLY).
 *
 * Uso (credenciais só por env, nunca em argumento/arquivo):
 *   LEGADO_MYSQL_URL=mysql://ro_user:…@host:3306/eunenem \
 *   DATABASE_URL=postgresql://… \
 *   tsx scripts/legado-resgates-import.ts --origem "restore-2026-12-xx" \
 *     --snapshot-tomado-em 2026-12-10T03:00:00Z --ator ops@eunenem.com
 *
 * Imprime só o manifesto (contagens/somas agregadas, sem PII).
 */
import { parseArgs } from 'node:util';
import mysql from 'mysql2/promise';
import { importarSnapshotLegado } from '../apps/eunenem-server/server/legado-resgates/importar.js';
import { createDatabase } from '../src/adapters/database.js';

const { values } = parseArgs({
  options: {
    origem: { type: 'string' },
    'snapshot-tomado-em': { type: 'string' },
    ator: { type: 'string' },
  },
});
const mysqlUrl = process.env.LEGADO_MYSQL_URL;
const pgUrl = process.env.DATABASE_URL;
const snapshotTomadoEm = new Date(values['snapshot-tomado-em'] ?? '');
if (
  !mysqlUrl ||
  !pgUrl ||
  !values.origem ||
  !values.ator ||
  Number.isNaN(snapshotTomadoEm.getTime())
) {
  console.error(
    'Uso: LEGADO_MYSQL_URL=… DATABASE_URL=… tsx scripts/legado-resgates-import.ts --origem <rótulo> --snapshot-tomado-em <ISO> --ator <email>',
  );
  process.exit(2);
}

const conn = await mysql.createConnection(mysqlUrl);
const db = createDatabase(pgUrl);
try {
  const r = await importarSnapshotLegado(db, conn, {
    origem: values.origem,
    snapshotTomadoEm,
    ator: values.ator,
  });
  console.log(
    JSON.stringify(
      { snapshotId: r.snapshotId, jaImportado: r.jaImportado, manifest: r.manifest },
      null,
      2,
    ),
  );
} finally {
  await conn.end();
  await db.destroy();
}
