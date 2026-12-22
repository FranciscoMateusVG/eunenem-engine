import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Kysely, Migrator, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { down as downStripeRefundOperations } from '../../migrations/20260913_055_add_stripe_refund_operations.js';
import catalogSnapshot from '../../migrations/seed/20260727_045_catalog.json';
import listasSnapshot from '../../migrations/seed/20260727_045_listas-prontas.json';
import { createMigrationProvider } from '../helpers/migration-provider.js';

const CATALOG_CATEGORY_LABELS = [
  ['fraldas', 'fraldas'],
  ['higiene', 'higiene'],
  ['roupa', 'roupinhas'],
  ['soninho', 'soninho'],
  ['alimentacao', 'alimentação'],
  ['passeio', 'passeio'],
  ['brinquedo', 'brinquedos'],
  ['outros', 'outros'],
] as const;

const CATALOG_SNAPSHOT_SHA256 = '31345d2e3c1580f49186f311efedd8379f405c7064ed70690fc8c651553157b7';
const LISTAS_SNAPSHOT_SHA256 = '450b7404db7c38af67d30d04cfff778605139d1e93a76487a81cc7f7517c1c2a';

async function sha256(url: URL): Promise<string> {
  return createHash('sha256')
    .update(await readFile(url))
    .digest('hex');
}

describe('Migration round-trip', () => {
  let container: StartedPostgreSqlContainer;
  let db: Kysely<unknown>;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16')
      .withDatabase('frame')
      .withUsername('frame')
      .withPassword('frame')
      .start();

    db = new Kysely({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ connectionString: container.getConnectionUri() }),
      }),
    });
  }, 60000);

  afterAll(async () => {
    await db.destroy();
    await container.stop();
  });

  it('pins immutable catalog seed snapshot bytes', async () => {
    expect(
      await sha256(new URL('../../migrations/seed/20260727_045_catalog.json', import.meta.url)),
    ).toBe(CATALOG_SNAPSHOT_SHA256);
    expect(
      await sha256(
        new URL('../../migrations/seed/20260727_045_listas-prontas.json', import.meta.url),
      ),
    ).toBe(LISTAS_SNAPSHOT_SHA256);
  });

  it('should migrate up and down cleanly', async () => {
    const migrator = new Migrator({
      db,
      provider: createMigrationProvider(),
    });

    const upResult = await migrator.migrateToLatest();
    expect(upResult.error).toBeUndefined();
    expect(upResult.results?.every((result) => result.status === 'Success')).toBe(true);

    const tableNames = await listTableNames(db);
    expect(tableNames).toContain('cats');
    expect(tableNames).toContain('campanhas');
    expect(tableNames).toContain('recebedores');
    expect(tableNames).toContain('usuarios');
    expect(tableNames).toContain('contas');
    expect(tableNames).toContain('users');
    expect(tableNames).toContain('sessions');
    expect(tableNames).toContain('accounts');
    expect(tableNames).toContain('verifications');
    expect(tableNames).toContain('rate_limit');
    expect(tableNames).toContain('pagamentos');
    expect(tableNames).toContain('payment_webhook_events');
    expect(tableNames).toContain('lancamentos_financeiros');
    expect(tableNames).toContain('repasses_recebedor');
    expect(tableNames).toContain('eventos');
    expect(tableNames).toContain('convites');
    expect(tableNames).toContain('listas_de_convidados');
    expect(tableNames).toContain('convidados');

    const desativadoEmCol = await getColumn(db, 'usuarios', 'desativado_em');
    expect(desativadoEmCol?.data_type).toBe('timestamp with time zone');
    expect(desativadoEmCol?.is_nullable).toBe('YES');

    // Migrations layered ON TOP of the evento migration (026 create_evento):
    //   - 20260615_023_expand_convites_fonte_check (CHECK only, no table)
    //   - 20260623_026_create_perfil_criador → perfil_criadores
    //   - 20260623_027_recebedores_dados_conta (recebedores ALTER, no table)
    //   - 20260623_028_create_dados_recebimento_usuario → dados_recebimento_usuario
    //
    // NOTE (duplicate migration-number smell): the migration set contains
    // TWO files numbered "026" (20260611_026_create_evento and
    // 20260623_026_create_perfil_criador) and TWO numbered "023"
    // (20260608_023_lancamentos_financeiros_per_item and
    // 20260615_023_expand_convites_fonte_check). The kysely migration
    // provider keys on the FULL filename (basename without extension) and
    // sorts lexically, so the dates disambiguate them and ordering is
    // well-defined — but the colliding numeric prefixes are a real naming
    // smell. Renaming production migration files is out of scope/risky;
    // this test is made correct against the current files instead.
    expect(tableNames).toContain('perfil_criadores');
    // dados_recebimento_usuario (028) was DROPPED by migration 039 (recebedor-
    // per-campanha unification) — no longer expected to exist post-migrateToLatest.
    expect(tableNames).not.toContain('dados_recebimento_usuario');
    expect(tableNames).toContain('resgates_pendentes');
    // 038 resgates_pendentes_por_campanha: PK is id_campanha now, not id_usuario.
    expect(await getColumn(db, 'resgates_pendentes', 'id_campanha')).toBeDefined();
    expect(await getColumn(db, 'resgates_pendentes', 'id_usuario')).toBeUndefined();

    // 035 create_perfil_campanhas (aperture-aphk8): table + campanhas.slug.
    expect(tableNames).toContain('perfil_campanhas');
    const campanhaSlugCol = await getColumn(db, 'campanhas', 'slug');
    expect(campanhaSlugCol?.data_type).toBe('character varying');
    expect(campanhaSlugCol?.character_maximum_length).toBe(60);
    expect(campanhaSlugCol?.is_nullable).toBe('YES');

    // 040 add_personalizacao_to_perfil_campanhas (aperture-hsxim): the actual
    //   TIP now (20260710_040 sorts last). Adds three nullable TweaksPanel
    //   ("Personalizar") columns to perfil_campanhas — papais (varchar 120),
    //   cor_primaria + cor_acento (varchar 20). All nullable free text/hex.
    const papaisCol = await getColumn(db, 'perfil_campanhas', 'papais');
    expect(papaisCol?.data_type).toBe('character varying');
    expect(papaisCol?.character_maximum_length).toBe(120);
    expect(papaisCol?.is_nullable).toBe('YES');
    expect((await getColumn(db, 'perfil_campanhas', 'cor_primaria'))?.is_nullable).toBe('YES');
    expect((await getColumn(db, 'perfil_campanhas', 'cor_acento'))?.is_nullable).toBe('YES');

    // 041 add_slug_alterado_em_to_campanhas (aperture-aphk8): the actual TIP
    //   now (20260711_041 sorts last). Adds nullable campanhas.slug_alterado_em
    //   (timestamptz) — the "already used the one-time perfil slug swap?" flag.
    const slugAlteradoCol = await getColumn(db, 'campanhas', 'slug_alterado_em');
    expect(slugAlteradoCol?.data_type).toBe('timestamp with time zone');
    expect(slugAlteradoCol?.is_nullable).toBe('YES');

    // 20260716_042_repasse_transfer (aperture-vvh2j): the actual TIP now.
    //   Adds the transfer bookkeeping columns to repasses_recebedor + the
    //   append-only repasse_transfer_attempts audit table, and widens the
    //   status CHECK to the full 7-state transfer FSM.
    expect(tableNames).toContain('repasse_transfer_attempts');
    expect((await getColumn(db, 'repasses_recebedor', 'transfer_referencia'))?.is_nullable).toBe(
      'YES',
    );
    expect((await getColumn(db, 'repasses_recebedor', 'transfer_attempts'))?.is_nullable).toBe(
      'NO',
    );
    expect(await getColumn(db, 'repasses_recebedor', 'inter_codigo_solicitacao')).toBeDefined();
    expect(await getColumn(db, 'repasses_recebedor', 'last_transfer_error')).toBeDefined();

    // 20260908_050_repasse_attempt_diagnostics (aperture-9jg7h): nullable,
    // finite, safe provider evidence on the existing intent-first trail.
    for (const column of [
      'operation',
      'http_status',
      'provider_request_id',
      'response_class',
      'diagnostic_code',
      'diagnostic_field',
      'diagnostic_reason',
      'duration_ms',
      'state_before',
      'state_after',
    ]) {
      expect((await getColumn(db, 'repasse_transfer_attempts', column))?.is_nullable).toBe('YES');
    }
    const httpStatusConstraint = await getConstraintDefinition(
      db,
      'repasse_attempt_http_status_check',
    );
    expect(httpStatusConstraint).toContain('http_status >= 100');
    expect(httpStatusConstraint).toContain('http_status <= 599');
    const durationConstraint = await getConstraintDefinition(
      db,
      'repasse_attempt_duration_ms_check',
    );
    expect(durationConstraint).toContain('duration_ms >= 0');
    expect(durationConstraint).toContain('duration_ms <= 120000');
    expect(
      await getConstraintDefinition(db, 'repasse_attempt_provider_request_id_check'),
    ).toContain('A-Za-z0-9');

    // 20260908_051_repasse_private_provider_error (aperture-dr4mo): private,
    // nullable response evidence with a database byte-cap backstop.
    for (const column of ['provider_error_body_private', 'provider_error_body_truncated']) {
      expect((await getColumn(db, 'repasse_transfer_attempts', column))?.is_nullable).toBe('YES');
    }
    const privateErrorConstraint = await getConstraintDefinition(
      db,
      'repasse_attempt_private_error_pair_check',
    );
    expect(privateErrorConstraint).toContain('octet_length(provider_error_body_private) <= 16384');
    expect(privateErrorConstraint).toContain('provider_error_body_truncated IS NOT NULL');

    // 20260908_052_repasse_bank_handoff (aperture-62ok9): distinct platform
    // handoff state/timestamp, without a ledger settlement timestamp.
    expect((await getColumn(db, 'repasses_recebedor', 'enviado_ao_banco_em'))?.is_nullable).toBe(
      'YES',
    );
    expect(await getConstraintDefinition(db, 'repasses_recebedor_bank_handoff_check')).toContain(
      'enviado_ao_banco_em IS NOT NULL',
    );
    expect(await getConstraintDefinition(db, 'repasses_recebedor_status_check')).toContain(
      'enviado_ao_banco',
    );

    // 20260716_043_repasse_manual_resolution (aperture-477nz): the actual TIP
    //   now. Adds repasses_recebedor.needs_manual_resolution (NOT NULL default
    //   false) + the repasse_reconciliacao_candidatos table (masked-chave
    //   search candidates for admin manual resolution).
    expect(tableNames).toContain('repasse_reconciliacao_candidatos');
    expect(
      (await getColumn(db, 'repasses_recebedor', 'needs_manual_resolution'))?.is_nullable,
    ).toBe('NO');

    // 20260727_045_catalogo_admin (aperture-ldo5d): immutable JSON snapshots
    // become the platform-global catalog. Assert full field equivalence rather
    // than only "migration returned success": an empty/partial backfill is a
    // broken catalog even when its tables exist.
    expect(tableNames).toContain('catalogo_categorias');
    expect(tableNames).toContain('catalogo_produtos');
    expect(tableNames).toContain('catalogo_listas');
    expect(tableNames).toContain('catalogo_lista_itens');
    const initialCampaignDefault = await getColumn(
      db,
      'catalogo_listas',
      'aplicar_campanha_inicial',
    );
    expect(initialCampaignDefault).toMatchObject({
      data_type: 'boolean',
      is_nullable: 'NO',
    });
    expect(await getIndexDefinition(db, 'catalogo_listas_initial_campaign_default_uniq')).toContain(
      'WHERE (aplicar_campanha_inicial = true)',
    );
    const initialCampaignRows = await sql<{ id: string; selected: boolean }>`
      SELECT id, aplicar_campanha_inicial AS selected
      FROM catalogo_listas
      ORDER BY id
      LIMIT 2
    `.execute(db);
    expect(initialCampaignRows.rows).toHaveLength(2);
    expect(initialCampaignRows.rows.every(({ selected }) => selected === false)).toBe(true);
    const [firstInitialCampaignRow, secondInitialCampaignRow] = initialCampaignRows.rows;
    if (!firstInitialCampaignRow || !secondInitialCampaignRow) {
      throw new Error('catalog seed must contain at least two ready lists');
    }
    await sql`
      UPDATE catalogo_listas
      SET aplicar_campanha_inicial = true
      WHERE id = ${firstInitialCampaignRow.id}
    `.execute(db);
    await expect(
      sql`
        UPDATE catalogo_listas
        SET aplicar_campanha_inicial = true
        WHERE id = ${secondInitialCampaignRow.id}
      `.execute(db),
    ).rejects.toThrow();
    await sql`UPDATE catalogo_listas SET aplicar_campanha_inicial = false`.execute(db);

    const categoryRows = await sql<{
      slug: string;
      label: string;
      position: number;
    }>`SELECT slug, label, position
       FROM catalogo_categorias
       ORDER BY position`.execute(db);
    expect(categoryRows.rows).toEqual(
      CATALOG_CATEGORY_LABELS.map(([slug, label], position) => ({ slug, label, position })),
    );

    const productRows = await sql<{
      id_legado: string;
      nome: string;
      preco_cents: string;
      quantidade_sugerida: number;
      emoji: string;
      bg_color: string;
      category_slug: string;
      position: number;
      image_url: string | null;
      popularidade: number | null;
      ativo: boolean;
    }>`SELECT
         p.id_legado, p.nome, p.preco_cents, p.quantidade_sugerida,
         p.emoji, p.bg_color, c.slug AS category_slug, p.position,
         p.image_url, p.popularidade, p.ativo
       FROM catalogo_produtos p
       JOIN catalogo_categorias c ON c.id = p.id_categoria
       ORDER BY c.position, p.position`.execute(db);

    const expectedProducts = [];
    const nextPositionByCategory = new Map<string, number>();
    for (const product of catalogSnapshot) {
      const position = nextPositionByCategory.get(product.category) ?? 0;
      nextPositionByCategory.set(product.category, position + 1);
      expectedProducts.push({
        id_legado: product.id,
        nome: product.name,
        preco_cents: String(Math.round(product.price * 100)),
        quantidade_sugerida: product.suggestedQty,
        emoji: product.emoji,
        bg_color: product.bgColor,
        category_slug: product.category,
        position,
        image_url: product.imageUrl,
        popularidade: 'popularity' in product ? product.popularity : null,
        ativo: true,
      });
    }
    const categoryRank = new Map<string, number>(
      CATALOG_CATEGORY_LABELS.map(([slug], position) => [slug, position]),
    );
    expectedProducts.sort(
      (left, right) =>
        (categoryRank.get(left.category_slug) ?? -1) -
          (categoryRank.get(right.category_slug) ?? -1) || left.position - right.position,
    );
    expect(productRows.rows).toHaveLength(501);
    expect(productRows.rows).toEqual(expectedProducts);

    const listRows = await sql<{
      slug: string;
      nome: string;
      descricao: string | null;
      image_url: string | null;
      position: number;
      ativo: boolean;
    }>`SELECT slug, nome, descricao, image_url, position, ativo
       FROM catalogo_listas
       ORDER BY position`.execute(db);
    expect(listRows.rows).toEqual(
      listasSnapshot.map((lista, position) => ({
        slug: lista.id,
        nome: lista.title,
        descricao: lista.description,
        image_url: lista.imageUrl,
        position,
        ativo: true,
      })),
    );

    const listItemRows = await sql<{
      list_slug: string;
      product_legacy_id: string;
      quantidade: number;
      position: number;
    }>`SELECT
         l.slug AS list_slug,
         p.id_legado AS product_legacy_id,
         li.quantidade,
         li.position
       FROM catalogo_lista_itens li
       JOIN catalogo_listas l ON l.id = li.id_lista
       JOIN catalogo_produtos p ON p.id = li.id_produto
       ORDER BY l.position, li.position`.execute(db);
    expect(listItemRows.rows).toHaveLength(77);
    expect(listItemRows.rows).toEqual(
      listasSnapshot.flatMap((lista) =>
        lista.items.map((item, position) => ({
          list_slug: lista.id,
          product_legacy_id: item.id,
          quantidade: item.suggestedQty,
          position,
        })),
      ),
    );

    const conviteRemetenteCol = await getColumn(db, 'convites', 'remetente');
    expect(conviteRemetenteCol?.data_type).toBe('character varying');
    expect(conviteRemetenteCol?.character_maximum_length).toBe(120);
    expect(conviteRemetenteCol?.is_nullable).toBe('NO');

    // 035 eventos_data_hora_nullable: data_hora is optional post-migration.
    const eventoDataHoraCol = await getColumn(db, 'eventos', 'data_hora');
    expect(eventoDataHoraCol?.is_nullable).toBe('YES');

    // 20260805_048_add_pix_cobranca_reconciliation: persisted PIX expiry plus
    // an operational worker lease. Both are nullable so legacy rows remain
    // valid; the partial index covers only deterministic due-PIX candidates.
    const pixExpiraEmCol = await getColumn(db, 'pagamentos', 'intencao_expira_em');
    expect(pixExpiraEmCol?.data_type).toBe('timestamp with time zone');
    expect(pixExpiraEmCol?.is_nullable).toBe('YES');
    const pixClaimedUntilCol = await getColumn(db, 'pagamentos', 'pix_reconciliacao_claimed_until');
    expect(pixClaimedUntilCol?.data_type).toBe('timestamp with time zone');
    expect(pixClaimedUntilCol?.is_nullable).toBe('YES');
    expect(await listIndexNames(db, 'pagamentos')).toContain(
      'pagamentos_pix_reconciliacao_due_idx',
    );

    // 20260805_049_add_inter_pix_refunds: Inter refund state is durable
    // because devolucao is asynchronous. Provider identifiers only; no PII.
    expect(tableNames).toContain('pix_cobranca_devolucoes');
    const e2eExternalRefCol = await getColumn(db, 'pagamentos', 'intencao_e2e_external_ref');
    expect(e2eExternalRefCol?.data_type).toBe('text');
    expect(e2eExternalRefCol?.is_nullable).toBe('YES');
    expect(await listIndexNames(db, 'pagamentos')).toContain('pagamentos_intencao_e2e_ref_uniq');
    const e2eExternalRefIndex = await getIndexDefinition(db, 'pagamentos_intencao_e2e_ref_uniq');
    expect(e2eExternalRefIndex).toContain('CREATE UNIQUE INDEX');
    expect(e2eExternalRefIndex).toContain('WHERE (intencao_e2e_external_ref IS NOT NULL)');

    const refundIdCol = await getColumn(db, 'pix_cobranca_devolucoes', 'id_devolucao');
    expect(refundIdCol?.data_type).toBe('character varying');
    expect(refundIdCol?.character_maximum_length).toBe(35);
    expect(refundIdCol?.is_nullable).toBe('NO');
    expect((await getColumn(db, 'pix_cobranca_devolucoes', 'amount_cents'))?.data_type).toBe(
      'bigint',
    );
    expect((await getColumn(db, 'pix_cobranca_devolucoes', 'status'))?.is_nullable).toBe('NO');
    expect((await getColumn(db, 'pix_cobranca_devolucoes', 'rtr_id'))?.is_nullable).toBe('YES');
    expect(await listIndexNames(db, 'pix_cobranca_devolucoes')).toEqual(
      expect.arrayContaining([
        'pix_cobranca_devolucoes_pkey',
        'pix_cobranca_devolucoes_id_pagamento_uniq',
        'pix_cobranca_devolucoes_e2e_id_id_devolucao_uniq',
        'pix_cobranca_devolucoes_rtr_id_idx',
      ]),
    );

    const refundIdConstraint = await getConstraintDefinition(
      db,
      'pix_cobranca_devolucoes_id_devolucao_check',
    );
    expect(refundIdConstraint).toContain('^[A-Za-z0-9]+$');
    expect(refundIdConstraint).toContain('char_length');
    expect(refundIdConstraint).toContain('26');
    expect(refundIdConstraint).toContain('35');
    const refundE2eConstraint = await getConstraintDefinition(
      db,
      'pix_cobranca_devolucoes_e2e_id_check',
    );
    expect(refundE2eConstraint).toContain('char_length');
    expect(refundE2eConstraint).toContain('32');
    expect(refundE2eConstraint).toContain('^[A-Za-z0-9]+$');
    expect(
      await getConstraintDefinition(db, 'pix_cobranca_devolucoes_amount_cents_check'),
    ).toContain('amount_cents > 0');
    const refundStatusConstraint = await getConstraintDefinition(
      db,
      'pix_cobranca_devolucoes_status_check',
    );
    for (const status of ['em_processamento', 'devolvida', 'nao_realizada', 'rejeitada']) {
      expect(refundStatusConstraint).toContain(status);
    }
    expect(refundStatusConstraint).not.toContain('cancelada');

    // The DB backstop accepts both identifier boundaries and rejects values
    // outside them, non-ASCII-alphanumeric ids, and non-positive amounts.
    await insertRefundConstraintFixture(db);
    await expectInsertRefund(db, 'A'.repeat(26), 1, true, 'E'.repeat(32));
    await expectInsertRefund(db, 'Z'.repeat(35), 1, true);
    await expectInsertRefund(db, 'A'.repeat(25), 1, false);
    await expectInsertRefund(db, 'A'.repeat(36), 1, false);
    await expectInsertRefund(db, `${'A'.repeat(25)}-`, 1, false);
    await expectInsertRefund(db, 'A'.repeat(26), 0, false);
    await expectInsertRefund(db, 'A'.repeat(26), 1, false, 'E'.repeat(31));
    await expectInsertRefund(db, 'A'.repeat(26), 1, false, 'E'.repeat(33));
    await expectInsertRefund(db, 'A'.repeat(26), 1, false, `${'E'.repeat(31)}-`);
    await sql`DELETE FROM pagamentos WHERE id = '20000000-0000-4000-8000-000000000049'`.execute(db);
    await sql`DELETE FROM campanhas WHERE id = '10000000-0000-4000-8000-000000000049'`.execute(db);

    // 037 unify_evento_data_single_source (aperture-mu1v9): eventos rows may
    // be PARTIAL — modalidade AND tipo_evento are optional post-migration.
    expect((await getColumn(db, 'eventos', 'modalidade'))?.is_nullable).toBe('YES');
    expect((await getColumn(db, 'eventos', 'tipo_evento'))?.is_nullable).toBe('YES');

    // ── Roll back the post-evento migrations first (latest → earliest),
    //    so the subsequent evento down-step actually targets the evento
    //    migration. Each migrateDown() unwinds exactly the current tip, so
    //    this sequence must start at the LATEST migration and walk earlier.
    //    Adding a new migration on top REQUIRES prepending its down-step here.

    const indice = async (nome: string) =>
      (
        await sql<{
          n: number;
        }>`SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = ${nome}`.execute(db)
      ).rows[0]?.n === 1;

    // 089 repasses_multiplos_solicitados (aperture-vigbl): down restores the
    // one-pending-per-campanha index and drops the positive-amount CHECK.
    expect(await indice('repasses_um_solicitado_por_campanha')).toBe(false);
    expect((await migrator.migrateDown()).error).toBeUndefined();
    expect(await indice('repasses_um_solicitado_por_campanha')).toBe(true);

    // 088 sugestoes: additive queue, down drops only the new table/index.
    expect(await listTableNames(db)).toContain('sugestoes');
    expect(await indice('sugestoes_criada_em_idx')).toBe(true);
    expect((await migrator.migrateDown()).error).toBeUndefined();
    expect(await listTableNames(db)).not.toContain('sugestoes');
    expect(await indice('sugestoes_criada_em_idx')).toBe(false);

    // 087 pix_extrato_conciliacoes (aperture-s7njl): new audit table, down drops only it.
    const tabelaConciliacoes = async () =>
      (
        await sql<{
          name: string | null;
        }>`SELECT to_regclass('pix_extrato_conciliacoes')::text AS name`.execute(db)
      ).rows[0]?.name ?? null;
    expect(await tabelaConciliacoes()).toBe('pix_extrato_conciliacoes');
    expect(await indice('pix_extrato_conciliacoes_e2e_uniq')).toBe(true);
    expect((await migrator.migrateDown()).error).toBeUndefined();
    expect(await tabelaConciliacoes()).toBeNull();
    expect(await indice('pix_extrato_conciliacoes_e2e_uniq')).toBe(false);
    expect(await listTableNames(db)).toContain('pagamentos');

    // 086 legado_* gift / e-mail / aguardando columns (aperture-2ttnw): additive, down drops only them.
    const temColuna = async (tabela: string, nome: string) =>
      (await getColumn(db, tabela, nome)) !== undefined;
    const colunas086: [string, string][] = [
      ['legado_pagamentos', 'presente'],
      ['legado_pagamentos', 'presenteador'],
      ['legado_pagamentos', 'aguardando_contado'],
      ['legado_beneficiarios', 'email'],
      ['legado_beneficiarios', 'aguardando_liberacao_cents'],
      ['legado_beneficiarios', 'aguardando_liberacao_antigo_cents'],
    ];
    for (const [t, c] of colunas086) expect(await temColuna(t, c), `${t}.${c}`).toBe(true);
    expect(await indice('legado_beneficiarios_email_idx')).toBe(true);
    expect((await migrator.migrateDown()).error).toBeUndefined();
    for (const [t, c] of colunas086) expect(await temColuna(t, c), `${t}.${c}`).toBe(false);
    expect(await indice('legado_beneficiarios_email_idx')).toBe(false);
    expect(await temColuna('legado_beneficiarios', 'documento')).toBe(true);

    // 085 legado_beneficiarios CPF search index (aperture-i8x75): additive, down drops only it.
    expect(await indice('legado_beneficiarios_cpf_idx')).toBe(true);
    expect((await migrator.migrateDown()).error).toBeUndefined();
    expect(await indice('legado_beneficiarios_cpf_idx')).toBe(false);
    expect(await indice('legado_beneficiarios_com_saldo_idx')).toBe(true);

    // 084 legado_* read indexes (aperture-vi6zx): additive, down drops only them.
    const indices084 = [
      'legado_beneficiarios_profile_idx',
      'legado_beneficiarios_com_saldo_idx',
      'legado_pedido_itens_pagamento_idx',
    ];
    for (const i of indices084) expect(await indice(i)).toBe(true);
    expect((await migrator.migrateDown()).error).toBeUndefined();
    for (const i of indices084) expect(await indice(i)).toBe(false);
    expect(await indice('legado_beneficiarios_pkey')).toBe(true);

    // 083 legado_* Resgates 1.0 read model (aperture-gjx7j): append-only
    // baixas/auditoria (incl. TRUNCATE); down drops everything while empty.
    const existe = async (nome: string) =>
      (
        await sql<{ n: number }>`SELECT count(*)::int AS n FROM information_schema.tables
          WHERE table_name = ${nome}`.execute(db)
      ).rows[0]?.n === 1;
    for (const t of [
      'legado_snapshots',
      'legado_beneficiarios',
      'legado_baixas',
      'legado_auditoria',
    ]) {
      expect(await existe(t)).toBe(true);
    }
    await expect(sql`TRUNCATE legado_baixas`.execute(db)).rejects.toThrow(/append-only/);
    await expect(sql`TRUNCATE legado_auditoria`.execute(db)).rejects.toThrow(/append-only/);
    expect((await migrator.migrateDown()).error).toBeUndefined();
    for (const t of [
      'legado_snapshots',
      'legado_beneficiarios',
      'legado_baixas',
      'legado_auditoria',
    ]) {
      expect(await existe(t)).toBe(false);
    }

    // 082 recebedores.endereco_* + nfse_emissoes.tomador_endereco (aperture-xdylg).
    const coluna = async (tabela: string, nome: string) =>
      (
        await sql<{ data_type: string }>`SELECT data_type FROM information_schema.columns
          WHERE table_name = ${tabela} AND column_name = ${nome}`.execute(db)
      ).rows[0]?.data_type;
    expect(await coluna('recebedores', 'endereco_codigo_municipio_ibge')).toBe('text');
    expect(await coluna('nfse_emissoes', 'tomador_endereco')).toBe('jsonb');
    expect((await migrator.migrateDown()).error).toBeUndefined();
    expect(await coluna('recebedores', 'endereco_codigo_municipio_ibge')).toBeUndefined();
    expect(await coluna('nfse_emissoes', 'tomador_endereco')).toBeUndefined();

    // 081 nfse_emissoes + nfse_numeracao (aperture-wp6j6).
    const tabela = async (nome: string) =>
      (await sql<{ name: string | null }>`SELECT to_regclass(${nome})::text AS name`.execute(db))
        .rows[0]?.name;
    expect(await tabela('nfse_emissoes')).toBe('nfse_emissoes');
    expect(await tabela('nfse_numeracao')).toBe('nfse_numeracao');
    expect((await migrator.migrateDown()).error).toBeUndefined();
    expect(await tabela('nfse_emissoes')).toBeNull();
    expect(await tabela('nfse_numeracao')).toBeNull();

    // 080 agradecimentos_presentes + campanha_privacidade.mensagem_agradecimento (aperture-bqvb5).
    const agradecimentos = async () =>
      (
        await sql<{
          name: string | null;
        }>`SELECT to_regclass('agradecimentos_presentes')::text AS name`.execute(db)
      ).rows[0]?.name;
    const mensagemCol = async () =>
      (
        await sql<{ data_type: string }>`SELECT data_type FROM information_schema.columns
          WHERE table_name = 'campanha_privacidade' AND column_name = 'mensagem_agradecimento'`.execute(
          db,
        )
      ).rows[0]?.data_type;
    expect(await agradecimentos()).toBe('agradecimentos_presentes');
    expect(await mensagemCol()).toBe('text');
    expect((await migrator.migrateDown()).error).toBeUndefined();
    expect(await agradecimentos()).toBeNull();
    expect(await mensagemCol()).toBeUndefined();

    // 079 campanhas.arquivada_em (aperture-bqvb5).
    const arquivadaEmCol = async () =>
      (
        await sql<{ data_type: string }>`SELECT data_type FROM information_schema.columns
          WHERE table_name = 'campanhas' AND column_name = 'arquivada_em'`.execute(db)
      ).rows[0]?.data_type;
    expect(await arquivadaEmCol()).toBe('timestamp with time zone');
    expect((await migrator.migrateDown()).error).toBeUndefined();
    expect(await arquivadaEmCol()).toBeUndefined();

    // 078 despesas a cada N meses + correção de um mês (aperture-9nmdo).
    expect((await getColumn(db, 'despesas_manuais', 'intervalo_meses'))?.is_nullable).toBe('NO');
    expect(
      (
        await sql<{
          name: string | null;
        }>`SELECT to_regclass('despesas_manuais_ajustes')::text AS name`.execute(db)
      ).rows[0]?.name,
    ).not.toBeNull();
    expect((await migrator.migrateDown()).error).toBeUndefined();
    expect(await getColumn(db, 'despesas_manuais', 'intervalo_meses')).toBeUndefined();
    expect(
      (
        await sql<{
          name: string | null;
        }>`SELECT to_regclass('despesas_manuais_ajustes')::text AS name`.execute(db)
      ).rows[0]?.name,
    ).toBeNull();

    // 077 repasse attempt 'reenvio_inter' operation.
    expect((await migrator.migrateDown()).error).toBeUndefined();

    // 076 list cohort range lookup.
    expect(
      (
        await sql<{
          name: string | null;
        }>`SELECT to_regclass('campanhas_plataforma_criada_analytics_idx')::text AS name`.execute(
          db,
        )
      ).rows[0]?.name,
    ).not.toBeNull();
    expect((await migrator.migrateDown()).error).toBeUndefined();
    expect(
      (
        await sql<{
          name: string | null;
        }>`SELECT to_regclass('campanhas_plataforma_criada_analytics_idx')::text AS name`.execute(
          db,
        )
      ).rows[0]?.name,
    ).toBeNull();

    // 075 additive health failure indexes.
    expect(
      (
        await sql<{
          name: string | null;
        }>`SELECT to_regclass('provider_attempt_failures_analytics_idx')::text AS name`.execute(db)
      ).rows[0]?.name,
    ).not.toBeNull();
    expect((await migrator.migrateDown()).error).toBeUndefined();
    expect(
      (
        await sql<{
          name: string | null;
        }>`SELECT to_regclass('provider_attempt_failures_analytics_idx')::text AS name`.execute(db)
      ).rows[0]?.name,
    ).toBeNull();

    // 074 additive analytics lookup indexes.
    expect(
      (
        await sql<{
          name: string | null;
        }>`SELECT to_regclass('lancamentos_pagamento_aprovacao_analytics_idx')::text AS name`.execute(
          db,
        )
      ).rows[0]?.name,
    ).not.toBeNull();
    expect((await migrator.migrateDown()).error).toBeUndefined();
    expect(
      (
        await sql<{
          name: string | null;
        }>`SELECT to_regclass('lancamentos_pagamento_aprovacao_analytics_idx')::text AS name`.execute(
          db,
        )
      ).rows[0]?.name,
    ).toBeNull();

    expect((await getColumn(db, 'contribuicoes', 'arquivada_em'))?.is_nullable).toBe('YES');
    expect((await migrator.migrateDown()).error).toBeUndefined();
    expect(await getColumn(db, 'contribuicoes', 'arquivada_em')).toBeUndefined();

    expect(await tableExists(db, 'pix_contestacoes')).toBe(true);
    expect((await getColumn(db, 'pix_contestacoes', 'estado'))?.is_nullable).toBe('NO');
    expect((await migrator.migrateDown()).error).toBeUndefined();
    expect(await tableExists(db, 'pix_contestacoes')).toBe(false);

    expect((await getColumn(db, 'payment_provider_operations', 'abandoned_at'))?.is_nullable).toBe(
      'YES',
    );
    expect((await migrator.migrateDown()).error).toBeUndefined();
    expect(await getColumn(db, 'payment_provider_operations', 'abandoned_at')).toBeUndefined();

    // 070 widens diagnostic without changing stored values.
    expect(
      (await getColumn(db, 'payment_provider_operation_attempt_facts', 'diagnostic'))?.data_type,
    ).toBe('text');
    expect((await migrator.migrateDown()).error).toBeUndefined();
    expect(
      (await getColumn(db, 'payment_provider_operation_attempt_facts', 'diagnostic'))?.data_type,
    ).toBe('character varying');

    // 069 attribution is nullable and reversible; no historical backfill.
    const attributionColumns = [
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_term',
      'utm_content',
      'gclid',
      'gbraid',
      'wbraid',
      'referrer',
      'landing_path',
      'captured_at',
    ];
    for (const field of attributionColumns) {
      const column = await getColumn(db, 'usuarios', `signup_${field}`);
      expect(column?.is_nullable).toBe('YES');
      expect(column?.data_type).toBe(field === 'captured_at' ? 'timestamp with time zone' : 'text');
    }
    expect((await migrator.migrateDown()).error).toBeUndefined();
    for (const field of attributionColumns)
      expect(await getColumn(db, 'usuarios', `signup_${field}`)).toBeUndefined();

    // 068 additive soft-delete; down restores the original columns.
    expect((await getColumn(db, 'despesas_manuais', 'excluida_em'))?.is_nullable).toBe('YES');
    expect((await getColumn(db, 'despesas_manuais', 'excluida_por'))?.is_nullable).toBe('YES');
    await expect(
      sql`INSERT INTO despesas_manuais(id_plataforma,nome,recorrencia,data,excluida_em)
      VALUES('30000000-0000-4000-8000-000000000068','Sintética','unica','2037-01-01',now())`.execute(
        db,
      ),
    ).rejects.toThrow();
    expect((await migrator.migrateDown()).error).toBeUndefined();
    expect(await getColumn(db, 'despesas_manuais', 'excluida_em')).toBeUndefined();
    expect(await getColumn(db, 'despesas_manuais', 'excluida_por')).toBeUndefined();

    // 067 despesas_manuais (aperture-0ngn4): CHECK coerente por tipo —
    // mensal exige dia 1–28 + início e nada de data; única só a data.
    const plataforma067 = '30000000-0000-4000-8000-000000000067';
    const despesa067 = (campos: string) =>
      sql
        .raw(
          `INSERT INTO despesas_manuais (id_plataforma, nome, recorrencia, dia_cobranca, inicio, fim, data)
           VALUES ('${plataforma067}', 'X', ${campos})`,
        )
        .execute(db);
    await expect(despesa067(`'mensal', 5, '2037-01-01', NULL, NULL`)).resolves.toBeDefined();
    await expect(despesa067(`'unica', NULL, NULL, NULL, '2037-01-01'`)).resolves.toBeDefined();
    await expect(despesa067(`'mensal', 29, '2037-01-01', NULL, NULL`)).rejects.toThrow();
    await expect(despesa067(`'mensal', 5, NULL, NULL, NULL`)).rejects.toThrow();
    await expect(despesa067(`'mensal', 5, '2037-01-01', '2036-12-31', NULL`)).rejects.toThrow();
    await expect(despesa067(`'unica', 5, NULL, NULL, '2037-01-01'`)).rejects.toThrow();
    await expect(despesa067(`'unica', NULL, '2037-01-01', NULL, NULL`)).rejects.toThrow();
    await sql`DELETE FROM despesas_manuais WHERE id_plataforma = ${plataforma067}`.execute(db);
    expect((await migrator.migrateDown()).error).toBeUndefined();
    expect(await tableExists(db, 'despesas_manuais_valores')).toBe(false);
    expect(await tableExists(db, 'despesas_manuais')).toBe(false);

    // 066 owner alert lifecycle emails widen the three type CHECKs; down
    // refuses while any new-type row exists, then narrows them back.
    for (const table of [
      'lifecycle_email_preferences',
      'lifecycle_email_events',
      'lifecycle_email_deliveries',
    ]) {
      const check = await getConstraintDefinition(db, `${table}_type_check`);
      expect(check).toContain('new_message');
      expect(check).toContain('presence_confirmed');
    }
    const alertUser = '30000000-0000-4000-8000-000000000066';
    await sql`INSERT INTO lifecycle_email_preferences(tenant_id,user_id,type,enabled)
      VALUES(${alertUser},${alertUser},'presence_confirmed',false)`.execute(db);
    const refusedAlerts = await migrator.migrateDown();
    expect(refusedAlerts.error).toBeDefined();
    await sql`DELETE FROM lifecycle_email_preferences WHERE user_id=${alertUser}`.execute(db);
    const downAlerts = await migrator.migrateDown();
    expect(downAlerts.error).toBeUndefined();
    expect(
      await getConstraintDefinition(db, 'lifecycle_email_deliveries_type_check'),
    ).not.toContain('new_message');

    // 065 campanha_privacidade (aperture-851nu): "Exibir recados publicamente".
    expect(await getColumn(db, 'campanha_privacidade', 'exibir_recados')).toMatchObject({
      is_nullable: 'NO',
    });
    const downPrivacidade = await migrator.migrateDown();
    expect(downPrivacidade.error).toBeUndefined();
    expect(await tableExists(db, 'campanha_privacidade')).toBe(false);

    expect(await tableExists(db, 'provider_fee_inter_scans')).toBe(true);
    expect((await migrator.migrateDown()).error).toBeUndefined();
    expect(await tableExists(db, 'provider_fee_inter_scans')).toBe(false);

    // 063 observed provider fees; preserve the historical tables below.
    expect(await tableExists(db, 'provider_fee_events')).toBe(true);
    expect(await tableExists(db, 'provider_fee_sync')).toBe(true);
    const downProviderFees = await migrator.migrateDown();
    expect(downProviderFees.error).toBeUndefined();
    expect(await tableExists(db, 'provider_fee_events')).toBe(false);
    expect(await tableExists(db, 'provider_fee_sync')).toBe(false);

    // 062 is a historical no-op: the design-only settings page needs no tables.
    for (const table of [
      'campanha_privacidade',
      'recado_moderacao',
      'solicitacoes_exclusao_conta',
    ]) {
      expect(await tableExists(db, table)).toBe(false);
    }
    const downSettingsPlaceholder = await migrator.migrateDown();
    expect(downSettingsPlaceholder.error).toBeUndefined();

    // 061 email_feedback (aperture-tykv8).
    expect(await tableExists(db, 'email_feedback')).toBe(true);
    const downEmailFeedback = await migrator.migrateDown();
    expect(downEmailFeedback.error).toBeUndefined();
    expect(await tableExists(db, 'email_feedback')).toBe(false);

    // Lifecycle email ledger/outbox (060).
    const down060 = await migrator.migrateDown();
    expect(down060.error).toBeUndefined();
    expect(await listTableNames(db)).not.toContain('lifecycle_email_deliveries');
    expect(await listTableNames(db)).not.toContain('lifecycle_email_preferences');

    // Invite permissions (059), sharing and permissions come next.
    expect((await getColumn(db, 'campanha_convites', 'permissoes'))?.is_nullable).toBe('NO');
    const downConvitesPermissoes = await migrator.migrateDown();
    expect(downConvitesPermissoes.error).toBeUndefined();
    expect(await getColumn(db, 'campanha_convites', 'permissoes')).toBeUndefined();
    const downSharing = await migrator.migrateDown();
    expect(downSharing.error).toBeUndefined();
    expect(await listTableNames(db)).not.toContain('campanha_convites');
    const downMembrosPermissoes = await migrator.migrateDown();
    expect(downMembrosPermissoes.error).toBeUndefined();
    expect(await tableExists(db, 'campanha_membros_permissoes')).toBe(false);

    const downDesativadoEm = await migrator.migrateDown();
    expect(downDesativadoEm.error).toBeUndefined();
    expect(await getColumn(db, 'usuarios', 'desativado_em')).toBeUndefined();

    // 20260916_056_catalogo_initial_campaign_default: removes only the
    // singleton template marker/index. It contains configuration, not copied
    // campaign evidence, so the ordinary reversible down is intentional.
    const downInitialCampaignDefault = await migrator.migrateDown();
    expect(downInitialCampaignDefault.error).toBeUndefined();
    expect(await getColumn(db, 'catalogo_listas', 'aplicar_campanha_inicial')).toBeUndefined();
    expect(
      await getIndexDefinition(db, 'catalogo_listas_initial_campaign_default_uniq'),
    ).toBeUndefined();

    // 20260913_055 is an empty-only rollback: once financial evidence exists,
    // down must fail without dropping or mutating either row.
    expect(await tableExists(db, 'stripe_refund_operations')).toBe(true);
    expect(await tableExists(db, 'stripe_refund_operation_facts')).toBe(true);
    await insertRefundConstraintFixture(db);
    await sql`
      INSERT INTO stripe_refund_operations
        (operation_id, payment_id, origin, amount_cents, currency, charge_ref,
         reason, state, attempt_count, provider_started_at)
      VALUES ('60000000-0000-4000-8000-000000000055',
        '20000000-0000-4000-8000-000000000049', 'admin', 1, 'brl',
        'ch_migration_055', 'requested_by_customer', 'provider_started', 1, now())
    `.execute(db);
    await sql`
      INSERT INTO stripe_refund_operation_facts
        (id, operation_id, attempt_no, fact_kind, idempotency_key, recorded_at)
      VALUES ('70000000-0000-4000-8000-000000000055',
        '60000000-0000-4000-8000-000000000055', 1, 'provider_started',
        'migration-055-attempt-1', now())
    `.execute(db);
    const refusedStripeRefundDown = await migrator.migrateDown();
    expect(refusedStripeRefundDown.error).toBeDefined();
    expect(await tableExists(db, 'stripe_refund_operations')).toBe(true);
    expect(await tableExists(db, 'stripe_refund_operation_facts')).toBe(true);
    expect(
      Number(
        (
          await sql<{
            count: string;
          }>`SELECT count(*)::text AS count FROM stripe_refund_operations`.execute(db)
        ).rows[0]?.count,
      ),
    ).toBe(1);
    expect(
      Number(
        (
          await sql<{
            count: string;
          }>`SELECT count(*)::text AS count FROM stripe_refund_operation_facts`.execute(db)
        ).rows[0]?.count,
      ),
    ).toBe(1);
    await sql`TRUNCATE stripe_refund_operation_facts, stripe_refund_operations`.execute(db);
    await sql`DELETE FROM pagamentos WHERE id = '20000000-0000-4000-8000-000000000049'`.execute(db);
    await sql`DELETE FROM campanhas WHERE id = '10000000-0000-4000-8000-000000000049'`.execute(db);
    const downStripeRefunds = await migrator.migrateDown();
    expect(downStripeRefunds.error).toBeUndefined();
    expect(await tableExists(db, 'stripe_refund_operations')).toBe(false);
    expect(await tableExists(db, 'stripe_refund_operation_facts')).toBe(false);

    // 20260910_054_webhook_ingress_platform (aperture-bsygp) → current TIP.
    expect(await getColumn(db, 'payment_webhook_events', 'ingress_platform_id')).toBeDefined();
    expect(await listIndexNames(db, 'payment_webhook_events')).toContain(
      'payment_webhook_events_unmatched_ingress_idx',
    );
    const downWebhookIngressPlatform = await migrator.migrateDown();
    expect(downWebhookIngressPlatform.error).toBeUndefined();
    expect(await getColumn(db, 'payment_webhook_events', 'ingress_platform_id')).toBeUndefined();

    // 20260909_053_payment_provider_recovery (aperture-iytxa) → current TIP.
    expect(await tableExists(db, 'payment_provider_operations')).toBe(true);
    expect(await tableExists(db, 'payment_provider_operation_attempt_facts')).toBe(true);
    expect(await getColumn(db, 'payment_webhook_events', 'processing_fence_token')).toBeDefined();
    const downPaymentRecovery = await migrator.migrateDown();
    expect(downPaymentRecovery.error).toBeUndefined();
    expect(await tableExists(db, 'payment_provider_operations')).toBe(false);
    expect(await tableExists(db, 'payment_provider_operation_attempt_facts')).toBe(false);
    expect(await getColumn(db, 'payment_webhook_events', 'processing_fence_token')).toBeUndefined();

    // 20260908_052_repasse_bank_handoff (aperture-62ok9) → current TIP.
    const downBankHandoff = await migrator.migrateDown();
    expect(downBankHandoff.error).toBeUndefined();
    expect(await getColumn(db, 'repasses_recebedor', 'enviado_ao_banco_em')).toBeUndefined();
    expect(
      await getColumn(db, 'repasse_transfer_attempts', 'provider_error_body_private'),
    ).toBeDefined();

    // 20260908_051_repasse_private_provider_error (aperture-dr4mo) → current TIP.
    const downPrivateProviderError = await migrator.migrateDown();
    expect(downPrivateProviderError.error).toBeUndefined();
    expect(
      await getColumn(db, 'repasse_transfer_attempts', 'provider_error_body_private'),
    ).toBeUndefined();
    expect(await getColumn(db, 'repasse_transfer_attempts', 'diagnostic_code')).toBeDefined();

    // 20260908_050_repasse_attempt_diagnostics (aperture-9jg7h) → current TIP.
    // Its down removes only the nullable diagnostic projection.
    const downRepasseAttemptDiagnostics = await migrator.migrateDown();
    expect(downRepasseAttemptDiagnostics.error).toBeUndefined();
    expect(await getColumn(db, 'repasse_transfer_attempts', 'provider_request_id')).toBeUndefined();
    expect(await getColumn(db, 'repasse_transfer_attempts', 'outcome')).toBeDefined();

    // 20260805_049_add_inter_pix_refunds (aperture-2nbg6) → the actual TIP.
    // Its down() removes the refund table, e2e reference, and lookup index.
    const downInterPixRefunds = await migrator.migrateDown();
    expect(downInterPixRefunds.error).toBeUndefined();
    expect(await listTableNames(db)).not.toContain('pix_cobranca_devolucoes');
    expect(await getColumn(db, 'pagamentos', 'intencao_e2e_external_ref')).toBeUndefined();
    expect(await listIndexNames(db, 'pagamentos')).not.toContain(
      'pagamentos_intencao_e2e_ref_uniq',
    );
    expect(await getColumn(db, 'pagamentos', 'intencao_expira_em')).toBeDefined();

    // 20260805_048_add_pix_cobranca_reconciliation (aperture-fpd0j) → the
    // TIP after 049. Its down() removes the partial candidate index and both
    // nullable reconciliation columns without touching payment rows.
    const downPixCobrancaReconciliation = await migrator.migrateDown();
    expect(downPixCobrancaReconciliation.error).toBeUndefined();
    expect(await getColumn(db, 'pagamentos', 'intencao_expira_em')).toBeUndefined();
    expect(await getColumn(db, 'pagamentos', 'pix_reconciliacao_claimed_until')).toBeUndefined();
    expect(await listIndexNames(db, 'pagamentos')).not.toContain(
      'pagamentos_pix_reconciliacao_due_idx',
    );
    expect(await getColumn(db, 'convites', 'assinatura')).toBeDefined();

    // ── aperture-hdftp CI repair (2026-07-07): the three convite-feature
    //    migrations below (032/033/034) landed on staging without prepending
    //    their down-steps here — the exact off-by-one this block warns about,
    //    now its THIRD occurrence. Prepended to restore alignment; the real
    //    tip is 20260705_034.

    // ── aperture-3vc12 CI repair (2026-07-09): 20260708_035_eventos_data_
    //    hora_nullable landed on staging in parallel with #359 WITHOUT
    //    prepending its down-step — the FOURTH occurrence of this off-by-one.
    //    Worse, it DUPLICATES the 035 number ('..._035_eventos...' sorts
    //    after '..._035_create_perfil...' so kysely ordering stays defined,
    //    but the numeric prefix collision is a naming smell — see the 023
    //    note above; renaming a DEPLOYED migration is forbidden because
    //    kysely_migration keys on the filename and would re-run it).

    // ── aperture-d3tlf CI repair (2026-08-05): 20260801_047_add_assinatura_
    //    to_convites (PR #55) landed on staging WITHOUT prepending its
    //    down-step here — the TWELFTH occurrence of the off-by-one this block
    //    warns about. Every staging PR inherited the red until this prepend.

    // 20260801_047_add_assinatura_to_convites (aperture-zy4uo) → the actual
    // TIP. Its down() drops only convites.assinatura.
    const downAssinatura = await migrator.migrateDown();
    expect(downAssinatura.error).toBeUndefined();
    expect(await getColumn(db, 'convites', 'assinatura')).toBeUndefined();
    expect(await listTableNames(db)).toContain('catalogo_admin_audit_events');

    // 20260727_046_catalogo_admin_audit (aperture-1bity) → the TIP after 047.
    // Its down() removes only the immutable audit trail and leaves the catalog.
    const downCatalogoAdminAudit = await migrator.migrateDown();
    expect(downCatalogoAdminAudit.error).toBeUndefined();
    expect(await listTableNames(db)).not.toContain('catalogo_admin_audit_events');
    expect(await listTableNames(db)).toContain('catalogo_produtos');

    // 20260727_045_catalogo_admin (aperture-ldo5d) → the TIP after 046.
    // Its down() drops all four catalog tables in FK-safe order.
    const downCatalogoAdmin = await migrator.migrateDown();
    expect(downCatalogoAdmin.error).toBeUndefined();
    const tablesAfterCatalogoDown = await listTableNames(db);
    expect(tablesAfterCatalogoDown).not.toContain('catalogo_lista_itens');
    expect(tablesAfterCatalogoDown).not.toContain('catalogo_listas');
    expect(tablesAfterCatalogoDown).not.toContain('catalogo_produtos');
    expect(tablesAfterCatalogoDown).not.toContain('catalogo_categorias');

    // 20260718_044_add_onboarding_concluido_em_to_usuarios (aperture-lrl1h) →
    //   the actual TIP after 045. Prepended per the contract above (ELEVENTH
    //   occurrence of the off-by-one this block warns about). Its down() drops
    //   usuarios.onboarding_concluido_em. THIS is the true first migrateDown.
    const downOnboardingConcluido = await migrator.migrateDown();
    expect(downOnboardingConcluido.error).toBeUndefined();
    expect(await getColumn(db, 'usuarios', 'onboarding_concluido_em')).toBeUndefined();

    // 20260716_043_repasse_manual_resolution (aperture-477nz) → the TIP after
    //   the 044 down-step above. Its down() drops the
    //   repasse_reconciliacao_candidatos table + the needs_manual_resolution
    //   column.
    const downManualResolution = await migrator.migrateDown();
    expect(downManualResolution.error).toBeUndefined();
    expect(await getColumn(db, 'repasses_recebedor', 'needs_manual_resolution')).toBeUndefined();
    expect(await listTableNames(db)).not.toContain('repasse_reconciliacao_candidatos');

    // 20260716_042_repasse_transfer (aperture-vvh2j) → now the tip after the
    //   043 down-step above. Its down() drops repasse_transfer_attempts + the
    //   4 transfer columns and restores the 2-state status CHECK.
    const downRepasseTransfer = await migrator.migrateDown();
    expect(downRepasseTransfer.error).toBeUndefined();
    expect(await getColumn(db, 'repasses_recebedor', 'transfer_referencia')).toBeUndefined();
    expect(await listTableNames(db)).not.toContain('repasse_transfer_attempts');

    // 20260711_041_add_slug_alterado_em_to_campanhas (aperture-aphk8) → now
    //   the SECOND migrateDown. Its down() drops campanhas.slug_alterado_em.
    const downSlugAlteradoEm = await migrator.migrateDown();
    expect(downSlugAlteradoEm.error).toBeUndefined();
    expect(await getColumn(db, 'campanhas', 'slug_alterado_em')).toBeUndefined();

    // 20260710_040_add_personalizacao_to_perfil_campanhas (aperture-hsxim) →
    //   now the SECOND migrateDown (EIGHTH occurrence of the off-by-one —
    //   also landed on top without prepending its down-step). Its down() drops
    //   the three TweaksPanel columns from perfil_campanhas.
    const downPersonalizacao = await migrator.migrateDown();
    expect(downPersonalizacao.error).toBeUndefined();
    expect(await getColumn(db, 'perfil_campanhas', 'papais')).toBeUndefined();
    expect(await getColumn(db, 'perfil_campanhas', 'cor_primaria')).toBeUndefined();
    expect(await getColumn(db, 'perfil_campanhas', 'cor_acento')).toBeUndefined();

    // 20260710_039_drop_dados_recebimento_usuario → now the SECOND migrateDown.
    //   Its down() recreates dados_recebimento_usuario
    //   (recebedor-per-campanha unification retired the usuario-level store).
    const downDropDadosRecebimento = await migrator.migrateDown();
    expect(downDropDadosRecebimento.error).toBeUndefined();
    expect(await listTableNames(db)).toContain('dados_recebimento_usuario');

    // 20260710_038_resgates_pendentes_por_campanha → the SECOND migrateDown.
    //   Its down() recreates resgates_pendentes keyed by id_usuario (the
    //   pre-recebedor-per-campanha shape).
    const downResgatesPorCampanha = await migrator.migrateDown();
    expect(downResgatesPorCampanha.error).toBeUndefined();
    expect(await getColumn(db, 'resgates_pendentes', 'id_usuario')).toBeDefined();
    expect(await getColumn(db, 'resgates_pendentes', 'id_campanha')).toBeUndefined();

    // 20260709_036_require_cpf_titular_on_pix_recebedor → the THIRD
    //   migrateDown. Its down() reverts the two variant CHECK constraints
    //   (recebedores + dados_recebimento_usuario) back to the pre-036 shape
    //   (cpf_titular required on conta rows only).
    const downRequireCpfTitularPix = await migrator.migrateDown();
    expect(downRequireCpfTitularPix.error).toBeUndefined();

    // 037 unify_evento_data_single_source (aperture-mu1v9) → the actual TIP
    //   (20260710_037 sorts last), so the FIRST migrateDown unwinds it:
    //   modalidade + tipo_evento back to NOT NULL (shape-only/lossy down —
    //   see the migration's comment).
    const downUnifyEventoData = await migrator.migrateDown();
    expect(downUnifyEventoData.error).toBeUndefined();
    expect((await getColumn(db, 'eventos', 'modalidade'))?.is_nullable).toBe('NO');
    expect((await getColumn(db, 'eventos', 'tipo_evento'))?.is_nullable).toBe('NO');

    // 035 eventos_data_hora_nullable → the SECOND migrateDown ('e' sorts
    //   after 'c'): data_hora back to NOT NULL.
    const downEventosDataHora = await migrator.migrateDown();
    expect(downEventosDataHora.error).toBeUndefined();
    expect((await getColumn(db, 'eventos', 'data_hora'))?.is_nullable).toBe('NO');

    // 035 create_perfil_campanhas (aperture-aphk8) → the THIRD migrateDown.
    //   Its down() drops the perfil_campanhas table, the campanhas_slug_idx
    //   index, and the campanhas.slug column.
    const downPerfilCampanhas = await migrator.migrateDown();
    expect(downPerfilCampanhas.error).toBeUndefined();
    expect(await listTableNames(db)).not.toContain('perfil_campanhas');
    expect(await getColumn(db, 'campanhas', 'slug')).toBeUndefined();
    expect(await listIndexNames(db, 'campanhas')).not.toContain('campanhas_slug_idx');

    // 034 drop_link_confirmacao_from_listas_de_convidados → previously the
    //   tip; now the SECOND migrateDown. Its down() restores the
    //   link_confirmacao column as nullable text (shape only — the dropped
    //   data is unrecoverable by design).
    const downDropLinkConfirmacao = await migrator.migrateDown();
    expect(downDropLinkConfirmacao.error).toBeUndefined();
    const linkConfirmacaoCol = await getColumn(db, 'listas_de_convidados', 'link_confirmacao');
    expect(linkConfirmacaoCol?.data_type).toBe('text');

    // 033 add_formato_mensagem_convite_to_listas_de_convidados → down()
    //   drops the formato CHECK constraint + the column.
    const downFormatoMensagem = await migrator.migrateDown();
    expect(downFormatoMensagem.error).toBeUndefined();
    expect(await getColumn(db, 'listas_de_convidados', 'formato_mensagem_convite')).toBeUndefined();

    // 032 expand_convidados_presenca_check → CHECK-constraint swap only
    //   (no table/column change observable via information_schema.columns);
    //   the error-undefined assertion is the observable here.
    const downExpandPresenca = await migrator.migrateDown();
    expect(downExpandPresenca.error).toBeUndefined();

    // create_cha_rifa_waitlist (landed 2026-06-29) → now the FOURTH
    //   migrateDown (the convite migrations above sort after it). Its
    //   filename (20260629_030_create_cha_rifa_waitlist) sorts AFTER
    //   20260628_031_add_genero_to_perfil_criador, so kysely's file-ordered
    //   runner applies it later — this down drops the cha_rifa_waitlist
    //   table. (Historical note: it too originally landed without
    //   prepending its down-step — same off-by-one, second occurrence.)
    const downChaRifaWaitlist = await migrator.migrateDown();
    expect(downChaRifaWaitlist.error).toBeUndefined();
    expect(await listTableNames(db)).not.toContain('cha_rifa_waitlist');

    // 031 add_genero_to_perfil_criador (aperture-neiwx) → now the SECOND
    //   migrateDown (cha_rifa_waitlist above is the true tip). Its down() drops
    //   the perfil_criadores.genero column + its CHECK (the table itself
    //   survives until the 026 down below).
    const downAddGenero = await migrator.migrateDown();
    expect(downAddGenero.error).toBeUndefined();
    expect(await listTableNames(db)).toContain('perfil_criadores'); // table still here

    // 030 create_resgates_pendentes (aperture-kj9el #4b) → landed before 031.
    //   Its down() drops the resgates_pendentes table. Without this step the
    //   next assertions target 029/028 while 030 is still applied → off-by-one
    //   false failures.
    const downResgatesPendentes = await migrator.migrateDown();
    expect(downResgatesPendentes.error).toBeUndefined();
    expect(await listTableNames(db)).not.toContain('resgates_pendentes');

    // 029 expand_convites_modelo_check (aperture-ypmyb) → its down() reverts
    //   the convites_modelo CHECK from the expanded 38-value list to the prior
    //   13-value list (no table delta; convites still exists, dropped only by
    //   the evento down below). Without this step the next assertion targets
    //   028's table while 028 is still applied → false failure.
    const downExpandConvitesModelo = await migrator.migrateDown();
    expect(downExpandConvitesModelo.error).toBeUndefined();
    const modeloConstraintAfterDown = (await db
      .selectFrom('pg_constraint' as never)
      .select((_eb) => [
        // biome-ignore lint/suspicious/noExplicitAny: pg_constraint not in DB types
        sql<string>`pg_get_constraintdef(oid)`.as('def') as any,
      ])
      .where('conname' as never, '=', 'convites_modelo_check' as never)
      .executeTakeFirst()) as { def: string } | undefined;
    // After down(): a 38-list-only literal is gone; a 13-list literal remains.
    expect(modeloConstraintAfterDown?.def).not.toContain('xadrez-azul-suave');
    expect(modeloConstraintAfterDown?.def).toContain('elefantinho');

    // 028 create_dados_recebimento_usuario → drops dados_recebimento_usuario
    const downDadosRecebimento = await migrator.migrateDown();
    expect(downDadosRecebimento.error).toBeUndefined();
    expect(await listTableNames(db)).not.toContain('dados_recebimento_usuario');

    // 027 recebedores_dados_conta → recebedores ALTER (no table delta)
    const downRecebedoresDadosConta = await migrator.migrateDown();
    expect(downRecebedoresDadosConta.error).toBeUndefined();

    // 20260623_026 create_perfil_criador → drops perfil_criadores
    const downPerfilCriador = await migrator.migrateDown();
    expect(downPerfilCriador.error).toBeUndefined();
    expect(await listTableNames(db)).not.toContain('perfil_criadores');

    // 20260615_023 expand_convites_fonte_check → CHECK swap (no table delta);
    // convites still exists here (dropped only by the evento down below).
    const downExpandConvitesFonte = await migrator.migrateDown();
    expect(downExpandConvitesFonte.error).toBeUndefined();

    // 20260611_026 create_evento → drops the four evento-domain tables.
    const downEvento = await migrator.migrateDown();
    expect(downEvento.error).toBeUndefined();

    const tablesAfterEventoDown = await listTableNames(db);
    expect(tablesAfterEventoDown).not.toContain('eventos');
    expect(tablesAfterEventoDown).not.toContain('convites');
    expect(tablesAfterEventoDown).not.toContain('listas_de_convidados');
    expect(tablesAfterEventoDown).not.toContain('convidados');

    // ── Roll back migrations 025 → 019, which sit BETWEEN the evento
    //    migration (026) and the pi/ch migration (018). These are all
    //    column add/alter migrations (no table create/drop), so we assert
    //    on the column delta. Without unwinding these first, the
    //    subsequent `downPiCh` step would actually be rolling back 025,
    //    not 018, and every assertion below would be off-by-seven.

    // 025 add_mensagem_lida_em_to_pagamentos → drops pagamentos.mensagem_lida_em
    const downMensagemLida = await migrator.migrateDown();
    expect(downMensagemLida.error).toBeUndefined();
    expect(await getColumn(db, 'pagamentos', 'mensagem_lida_em')).toBeUndefined();

    // 024 add_tutorial_completado_em_to_usuarios → drops usuarios.tutorial_completado_em
    const downTutorialCompletado = await migrator.migrateDown();
    expect(downTutorialCompletado.error).toBeUndefined();
    expect(await getColumn(db, 'usuarios', 'tutorial_completado_em')).toBeUndefined();

    // 20260609_023 lancamentos_financeiros_per_item → drops
    // lancamentos_financeiros.id_item_pagamento
    const downLancamentosPerItem = await migrator.migrateDown();
    expect(downLancamentosPerItem.error).toBeUndefined();
    expect(await getColumn(db, 'lancamentos_financeiros', 'id_item_pagamento')).toBeUndefined();

    // 022 multi_item_pagamento_and_quantidade → drops intencao_items table,
    // restores the single-item pagamentos shape, drops contribuicoes.quantidade
    const downMultiItem = await migrator.migrateDown();
    expect(downMultiItem.error).toBeUndefined();
    expect(await listTableNames(db)).not.toContain('intencao_items');
    expect(await getColumn(db, 'contribuicoes', 'quantidade')).toBeUndefined();
    // down() of 022 restores the retired per-pagamento contribuição column.
    expect(await getColumn(db, 'pagamentos', 'intencao_id_contribuicao')).toBeDefined();

    // 021 extend_repasse_recebedor_fsm → drops repasses_recebedor.bank_transfer_ref
    const downRepasseFsm = await migrator.migrateDown();
    expect(downRepasseFsm.error).toBeUndefined();
    expect(await getColumn(db, 'repasses_recebedor', 'bank_transfer_ref')).toBeUndefined();

    // 020 add_balance_transaction_available_on_to_pagamentos → drops that column
    const downBalanceTxn = await migrator.migrateDown();
    expect(downBalanceTxn.error).toBeUndefined();
    expect(
      await getColumn(db, 'pagamentos', 'intencao_balance_transaction_available_on'),
    ).toBeUndefined();

    // 019 collapse_state_machines → drops intencao_contribuinte_* columns
    const downCollapseStateMachines = await migrator.migrateDown();
    expect(downCollapseStateMachines.error).toBeUndefined();
    expect(await getColumn(db, 'pagamentos', 'intencao_contribuinte_email')).toBeUndefined();

    // aperture-qatwz added two paginated-browse indexes on usuarios (013).
    // Verify the indexes exist (no new tables here — pure index migration).
    const indexes = await db
      .selectFrom('pg_indexes' as never)
      .select('indexname' as never)
      .where('schemaname' as never, '=', 'public' as never)
      .where('tablename' as never, '=', 'usuarios' as never)
      .execute();
    const indexNames = indexes.map((i: Record<string, unknown>) => i.indexname);
    expect(indexNames).toContain('usuarios_plataforma_criado_em_id_idx');
    expect(indexNames).toContain('usuarios_plataforma_nome_id_idx');

    // aperture-vcen4 widened sessions.ip_address to varchar(128) on top
    // of the BetterAuth migration 009 default of varchar(45) (014).
    // Verify the widened length is in effect.
    const ipColBefore = (await db
      .selectFrom('information_schema.columns' as never)
      .select(['character_maximum_length' as never])
      .where('table_schema' as never, '=', 'public' as never)
      .where('table_name' as never, '=', 'sessions' as never)
      .where('column_name' as never, '=', 'ip_address' as never)
      .executeTakeFirst()) as { character_maximum_length: number } | undefined;
    expect(ipColBefore?.character_maximum_length).toBe(128);

    // aperture-bjshv added the passthrough_surcharge tipo CHECK extension
    // (015). Verify the constraint allows the new literal — Postgres
    // surfaces pg_constraint rows for CHECK constraints; we read the
    // definition via pg_get_constraintdef.
    const tipoConstraint = (await db
      .selectFrom('pg_constraint' as never)
      .select((_eb) => [
        // biome-ignore lint/suspicious/noExplicitAny: pg_constraint not in DB types
        sql<string>`pg_get_constraintdef(oid)`.as('def') as any,
      ])
      .where('conname' as never, '=', 'lancamentos_financeiros_tipo_check' as never)
      .executeTakeFirst()) as { def: string } | undefined;
    expect(tipoConstraint?.def).toContain('credito_passthrough_surcharge');

    // aperture-1n6u8 created the payment_webhook_events archive table
    // (016). Verify the table + UNIQUE constraint exist.
    expect(tableNames).toContain('payment_webhook_events');
    const webhookConstraints = await db
      .selectFrom('pg_constraint' as never)
      .select('conname' as never)
      .where(
        'conrelid' as never,
        '=',
        // biome-ignore lint/suspicious/noExplicitAny: pg_catalog oid regclass not in DB types
        sql`'payment_webhook_events'::regclass` as any,
      )
      .execute();
    const conNames = webhookConstraints.map((c: Record<string, unknown>) => c.conname);
    expect(conNames).toContain('payment_webhook_events_provider_event_id_uniq');

    // aperture-led0r added matura_em column + partial index (017).
    const maturaEmCol = (await db
      .selectFrom('information_schema.columns' as never)
      .select(['is_nullable' as never, 'data_type' as never])
      .where('table_schema' as never, '=', 'public' as never)
      .where('table_name' as never, '=', 'lancamentos_financeiros' as never)
      .where('column_name' as never, '=', 'matura_em' as never)
      .executeTakeFirst()) as { is_nullable: string; data_type: string } | undefined;
    expect(maturaEmCol?.data_type).toBe('timestamp with time zone');
    expect(maturaEmCol?.is_nullable).toBe('NO');
    const lancamentoIndexes = await db
      .selectFrom('pg_indexes' as never)
      .select('indexname' as never)
      .where('schemaname' as never, '=', 'public' as never)
      .where('tablename' as never, '=', 'lancamentos_financeiros' as never)
      .execute();
    const lancamentoIdxNames = lancamentoIndexes.map((i: Record<string, unknown>) => i.indexname);
    expect(lancamentoIdxNames).toContain('lancamentos_pendentes_maturos_idx');

    // aperture-wif8s added intencao_payment_intent_external_ref +
    // intencao_charge_external_ref + 2 partial indexes (018).
    const piCol = (await db
      .selectFrom('information_schema.columns' as never)
      .select(['data_type' as never, 'is_nullable' as never])
      .where('table_schema' as never, '=', 'public' as never)
      .where('table_name' as never, '=', 'pagamentos' as never)
      .where('column_name' as never, '=', 'intencao_payment_intent_external_ref' as never)
      .executeTakeFirst()) as { data_type: string; is_nullable: string } | undefined;
    expect(piCol?.data_type).toBe('text');
    expect(piCol?.is_nullable).toBe('YES');
    const chCol = (await db
      .selectFrom('information_schema.columns' as never)
      .select(['data_type' as never, 'is_nullable' as never])
      .where('table_schema' as never, '=', 'public' as never)
      .where('table_name' as never, '=', 'pagamentos' as never)
      .where('column_name' as never, '=', 'intencao_charge_external_ref' as never)
      .executeTakeFirst()) as { data_type: string; is_nullable: string } | undefined;
    expect(chCol?.data_type).toBe('text');
    expect(chCol?.is_nullable).toBe('YES');
    const pagamentoIndexes = await db
      .selectFrom('pg_indexes' as never)
      .select('indexname' as never)
      .where('schemaname' as never, '=', 'public' as never)
      .where('tablename' as never, '=', 'pagamentos' as never)
      .execute();
    const pagamentoIdxNames = pagamentoIndexes.map((i: Record<string, unknown>) => i.indexname);
    expect(pagamentoIdxNames).toContain('pagamentos_intencao_pi_ref_idx');
    expect(pagamentoIdxNames).toContain('pagamentos_intencao_ch_ref_idx');

    // Migrate down (latest migration first). aperture-wif8s added pi+ch
    // columns + indexes (018) on top of led0r matura_em (017), webhook
    // archive (016), bjshv passthrough (015), vcen4 ip widen (014),
    // paginated-indexes (013), financeiro (012), pagamentos (011), slug
    // (010), better-auth (009), usuario (008).
    const downPiCh = await migrator.migrateDown();
    expect(downPiCh.error).toBeUndefined();

    expect(
      await getColumn(db, 'pagamentos', 'intencao_payment_intent_external_ref'),
    ).toBeUndefined();
    expect(await getColumn(db, 'pagamentos', 'intencao_charge_external_ref')).toBeUndefined();

    const downMaturaEm = await migrator.migrateDown();
    expect(downMaturaEm.error).toBeUndefined();

    expect(await getColumn(db, 'lancamentos_financeiros', 'matura_em')).toBeUndefined();

    const downWebhookEvents = await migrator.migrateDown();
    expect(downWebhookEvents.error).toBeUndefined();
    expect(await listTableNames(db)).not.toContain('payment_webhook_events');

    const downPassthroughTipo = await migrator.migrateDown();
    expect(downPassthroughTipo.error).toBeUndefined();

    // After down on 015, the constraint is back to the 2-literal enum.
    const tipoConstraintAfterDown = (await db
      .selectFrom('pg_constraint' as never)
      .select((_eb) => [
        // biome-ignore lint/suspicious/noExplicitAny: same
        sql<string>`pg_get_constraintdef(oid)`.as('def') as any,
      ])
      .where('conname' as never, '=', 'lancamentos_financeiros_tipo_check' as never)
      .executeTakeFirst()) as { def: string } | undefined;
    expect(tipoConstraintAfterDown?.def).not.toContain('credito_passthrough_surcharge');
    expect(tipoConstraintAfterDown?.def).toContain('credito_saldo_recebedor');

    const downIpAddressWiden = await migrator.migrateDown();
    expect(downIpAddressWiden.error).toBeUndefined();
    const ipColAfterDown = await getColumn(db, 'sessions', 'ip_address');
    expect(ipColAfterDown?.character_maximum_length).toBe(45);

    const downPaginatedIndexes = await migrator.migrateDown();
    expect(downPaginatedIndexes.error).toBeUndefined();
    const indexesAfterDown = await listIndexNames(db, 'usuarios');
    expect(indexesAfterDown).not.toContain('usuarios_plataforma_criado_em_id_idx');
    expect(indexesAfterDown).not.toContain('usuarios_plataforma_nome_id_idx');

    const downFinanceiro = await migrator.migrateDown();
    expect(downFinanceiro.error).toBeUndefined();

    const downPagamentos = await migrator.migrateDown();
    expect(downPagamentos.error).toBeUndefined();

    const downSlug = await migrator.migrateDown();
    expect(downSlug.error).toBeUndefined();

    const downBetterAuth = await migrator.migrateDown();
    expect(downBetterAuth.error).toBeUndefined();

    const downUsuario = await migrator.migrateDown();
    expect(downUsuario.error).toBeUndefined();

    const downGrupoContribuicoes = await migrator.migrateDown();
    expect(downGrupoContribuicoes.error).toBeUndefined();

    const downImagemUrlContribuicoes = await migrator.migrateDown();
    expect(downImagemUrlContribuicoes.error).toBeUndefined();

    const downCampanhasIdPlataforma = await migrator.migrateDown();
    expect(downCampanhasIdPlataforma.error).toBeUndefined();

    const downRecebedoresIdCarteira = await migrator.migrateDown();
    expect(downRecebedoresIdCarteira.error).toBeUndefined();

    const downRecebedores = await migrator.migrateDown();
    expect(downRecebedores.error).toBeUndefined();

    const downArrecadacaoAlter = await migrator.migrateDown();
    expect(downArrecadacaoAlter.error).toBeUndefined();

    const downArrecadacaoCreate = await migrator.migrateDown();
    expect(downArrecadacaoCreate.error).toBeUndefined();

    const tablesAfterArrecadacao = await listTableNames(db);
    expect(tablesAfterArrecadacao).not.toContain('campanhas');
    expect(tablesAfterArrecadacao).toContain('cats');

    const downCats = await migrator.migrateDown();
    expect(downCats.error).toBeUndefined();

    const tablesAfterCats = await listTableNames(db);
    expect(tablesAfterCats).not.toContain('cats');
  });

  it('keeps a concurrent evidence insert behind the locked empty-only Stripe refund down', async () => {
    const migrator = new Migrator({ db, provider: createMigrationProvider() });
    const upResult = await migrator.migrateToLatest();
    expect(upResult.error).toBeUndefined();
    await insertRefundConstraintFixture(db);

    const makeConnection = () =>
      new Kysely<unknown>({
        dialect: new PostgresDialect({
          pool: new pg.Pool({ connectionString: container.getConnectionUri(), max: 1 }),
        }),
      });
    const blockerDb = makeConnection();
    const downDb = makeConnection();
    const insertDb = makeConnection();

    let releaseBlocker: (() => void) | undefined;
    let signalBlockerReady: (() => void) | undefined;
    const blockerReady = new Promise<void>((resolve) => {
      signalBlockerReady = resolve;
    });
    const blockerRelease = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });
    const blocker = blockerDb.transaction().execute(async (tx) => {
      await sql`LOCK TABLE stripe_refund_operations IN ACCESS SHARE MODE`.execute(tx);
      signalBlockerReady?.();
      await blockerRelease;
    });
    await blockerReady;

    let signalDownPid: ((pid: number) => void) | undefined;
    const downPidReady = new Promise<number>((resolve) => {
      signalDownPid = resolve;
    });
    const down = downDb.transaction().execute(async (tx) => {
      const pid = await sql<{ pid: number }>`SELECT pg_backend_pid()::integer AS pid`.execute(tx);
      signalDownPid?.(pid.rows[0]?.pid as number);
      await downStripeRefundOperations(tx);
    });
    const downPid = await downPidReady;

    await expect
      .poll(
        async () => {
          const locks = await sql<{ child_locked: boolean; parent_waiting: boolean }>`
            SELECT
              bool_or(relation.relname = 'stripe_refund_operation_facts'
                AND locks.mode = 'AccessExclusiveLock' AND locks.granted) AS child_locked,
              bool_or(relation.relname = 'stripe_refund_operations'
                AND locks.mode = 'AccessExclusiveLock' AND NOT locks.granted) AS parent_waiting
            FROM pg_locks locks
            JOIN pg_class relation ON relation.oid = locks.relation
            JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
            WHERE locks.pid = ${downPid} AND namespace.nspname = 'public'
          `.execute(db);
          return locks.rows[0];
        },
        { timeout: 5_000, interval: 10 },
      )
      .toEqual({ child_locked: true, parent_waiting: true });

    let signalInsertPid: ((pid: number) => void) | undefined;
    const insertPidReady = new Promise<number>((resolve) => {
      signalInsertPid = resolve;
    });
    const insert = insertDb
      .transaction()
      .execute(async (tx) => {
        const pid = await sql<{ pid: number }>`SELECT pg_backend_pid()::integer AS pid`.execute(tx);
        signalInsertPid?.(pid.rows[0]?.pid as number);
        await sql`
          INSERT INTO stripe_refund_operations
            (operation_id, payment_id, origin, amount_cents, currency, charge_ref,
             reason, state)
          VALUES ('60000000-0000-4000-8000-000000000056',
            '20000000-0000-4000-8000-000000000049', 'admin', 1, 'brl',
            'ch_migration_055_race', 'requested_by_customer', 'reserved')
        `.execute(tx);
      })
      .then(
        () => ({ succeeded: true as const, error: undefined }),
        (error: unknown) => ({ succeeded: false as const, error }),
      );
    const insertPid = await insertPidReady;
    await expect
      .poll(
        async () => {
          const waiting = await sql<{ waiting: boolean }>`
            SELECT EXISTS (
              SELECT 1 FROM pg_locks locks
              JOIN pg_class relation ON relation.oid = locks.relation
              WHERE locks.pid = ${insertPid}
                AND relation.relname = 'stripe_refund_operations'
                AND locks.mode = 'RowExclusiveLock' AND NOT locks.granted
            ) AS waiting
          `.execute(db);
          return waiting.rows[0]?.waiting;
        },
        { timeout: 5_000, interval: 10 },
      )
      .toBe(true);

    releaseBlocker?.();
    await blocker;
    await expect(down).resolves.toBeUndefined();
    const insertResult = await insert;
    expect(insertResult.succeeded).toBe(false);
    expect(insertResult.error).toBeInstanceOf(Error);
    expect(await tableExists(db, 'stripe_refund_operations')).toBe(false);
    expect(await tableExists(db, 'stripe_refund_operation_facts')).toBe(false);

    await blockerDb.destroy();
    await downDb.destroy();
    await insertDb.destroy();
  });
});

async function listTableNames(db: Kysely<unknown>): Promise<string[]> {
  const tables = await db
    .selectFrom('information_schema.tables' as never)
    .select('table_name' as never)
    .where('table_schema' as never, '=', 'public' as never)
    .execute();

  return tables.map((table: Record<string, unknown>) => String(table.table_name));
}

async function listIndexNames(db: Kysely<unknown>, tableName: string): Promise<string[]> {
  const indexes = await db
    .selectFrom('pg_indexes' as never)
    .select('indexname' as never)
    .where('schemaname' as never, '=', 'public' as never)
    .where('tablename' as never, '=', tableName as never)
    .execute();

  return indexes.map((index: Record<string, unknown>) => String(index.indexname));
}

async function getConstraintDefinition(
  db: Kysely<unknown>,
  constraintName: string,
): Promise<string | undefined> {
  const result = (await db
    .selectFrom('pg_constraint' as never)
    .select((_eb) => [
      // biome-ignore lint/suspicious/noExplicitAny: pg_constraint is not in generated DB types
      sql<string>`pg_get_constraintdef(oid)`.as('definition') as any,
    ])
    .where('conname' as never, '=', constraintName as never)
    .executeTakeFirst()) as { definition: string } | undefined;

  return result?.definition;
}

async function getIndexDefinition(
  db: Kysely<unknown>,
  indexName: string,
): Promise<string | undefined> {
  const result = (await db
    .selectFrom('pg_indexes' as never)
    .select('indexdef' as never)
    .where('schemaname' as never, '=', 'public' as never)
    .where('indexname' as never, '=', indexName as never)
    .executeTakeFirst()) as { indexdef: string } | undefined;

  return result?.indexdef;
}

async function insertRefundConstraintFixture(db: Kysely<unknown>): Promise<void> {
  await sql`
    INSERT INTO campanhas (id, titulo, id_plataforma, criada_em)
    VALUES (
      '10000000-0000-4000-8000-000000000049',
      'Migration 049 constraint fixture',
      '50000000-0000-4000-8000-000000000049',
      now()
    )
  `.execute(db);

  await sql`
    INSERT INTO pagamentos (
      id,
      status,
      criado_em,
      atualizado_em,
      intencao_id,
      intencao_criada_em,
      intencao_id_campanha,
      intencao_metodo,
      intencao_total_paid_cents,
      intencao_total_contribution_cents,
      intencao_total_fee_cents,
      intencao_total_receiver_cents,
      intencao_total_surcharge_cents
    ) VALUES (
      '20000000-0000-4000-8000-000000000049',
      'pendente',
      now(),
      now(),
      '30000000-0000-4000-8000-000000000049',
      now(),
      '10000000-0000-4000-8000-000000000049',
      'pix',
      1,
      1,
      0,
      1,
      0
    )
  `.execute(db);
}

async function expectInsertRefund(
  db: Kysely<unknown>,
  idDevolucao: string,
  amountCents: number,
  shouldSucceed: boolean,
  e2eId = 'E1234567890123456789012345678901',
): Promise<void> {
  const insert = () =>
    sql`
    INSERT INTO pix_cobranca_devolucoes (
      id,
      id_pagamento,
      e2e_id,
      id_devolucao,
      amount_cents,
      status
    ) VALUES (
      '40000000-0000-4000-8000-000000000049',
      '20000000-0000-4000-8000-000000000049',
      ${e2eId},
      ${idDevolucao},
      ${amountCents},
      'em_processamento'
    )
  `.execute(db);

  if (shouldSucceed) {
    await expect(insert()).resolves.toBeDefined();
    await sql`
      DELETE FROM pix_cobranca_devolucoes
      WHERE id = '40000000-0000-4000-8000-000000000049'
    `.execute(db);
    return;
  }

  await expect(insert()).rejects.toThrow();
}

async function getColumn(
  db: Kysely<unknown>,
  tableName: string,
  columnName: string,
): Promise<
  | {
      data_type: string | null;
      is_nullable: string | null;
      character_maximum_length: number | null;
    }
  | undefined
> {
  return (await db
    .selectFrom('information_schema.columns' as never)
    .select(['data_type' as never, 'is_nullable' as never, 'character_maximum_length' as never])
    .where('table_schema' as never, '=', 'public' as never)
    .where('table_name' as never, '=', tableName as never)
    .where('column_name' as never, '=', columnName as never)
    .executeTakeFirst()) as
    | {
        data_type: string | null;
        is_nullable: string | null;
        character_maximum_length: number | null;
      }
    | undefined;
}

async function tableExists(db: Kysely<unknown>, tableName: string): Promise<boolean> {
  const found = await sql<{ exists: boolean }>`
    SELECT to_regclass('public.' || ${tableName}) IS NOT NULL AS exists
  `.execute(db);
  return found.rows[0]?.exists ?? false;
}
