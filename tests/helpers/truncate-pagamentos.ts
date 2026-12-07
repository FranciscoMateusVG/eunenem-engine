import { sql } from 'kysely';
import type { Database } from '../../src/adapters/database.js';

/**
 * Trunca a tabela `pagamentos` para testes de conformance.
 *
 * Most cross-BC references remain unconstrained UUIDs, but migration 049's
 * refund state intentionally owns a real FK to pagamentos. Delete that child
 * first, then clear the aggregate table.
 */
export async function truncatePagamentosTables(db: Database): Promise<void> {
  await sql`TRUNCATE stripe_refund_operation_facts, stripe_refund_operations CASCADE`.execute(db);
  // Migration 049 adds a real FK from PIX refund attempts to pagamentos.
  // Delete children first; the FK intentionally uses the default RESTRICT
  // semantics so payment history cannot disappear under a refund record.
  await db.deleteFrom('pix_cobranca_devolucoes').execute();
  // aperture-s7njl — statement-conciliation audit rows reference pagamentos.
  await db.deleteFrom('pix_extrato_conciliacoes').execute();
  await db.deleteFrom('pagamentos').execute();
}
