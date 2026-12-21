import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('sugestoes')
    .addColumn('id', 'uuid', (c) => c.primaryKey())
    .addColumn('id_usuario', 'uuid', (c) =>
      c.notNull().references('usuarios.id').onDelete('cascade'),
    )
    .addColumn('texto', 'text', (c) => c.notNull())
    .addColumn('contexto', 'varchar(500)', (c) => c.notNull())
    .addColumn('criada_em', 'timestamptz', (c) => c.notNull().defaultTo(sql`now()`))
    .addColumn('lida_em', 'timestamptz')
    .addCheckConstraint('sugestoes_texto_tamanho', sql`char_length(trim(texto)) between 5 and 2000`)
    .execute();
  await db.schema
    .createIndex('sugestoes_criada_em_idx')
    .on('sugestoes')
    .columns(['criada_em', 'id'])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('sugestoes').execute();
}
