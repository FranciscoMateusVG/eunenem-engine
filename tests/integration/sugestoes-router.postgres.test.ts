import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ServerDeps } from '../../apps/eunenem-server/server/auth/setup.js';
import { appRouter } from '../../apps/eunenem-server/server/trpc/router.js';
import { AuthServiceMemoria } from '../../src/adapters/usuario/auth-service.memory.js';
import { UsuarioRepositoryPostgres } from '../../src/adapters/usuario/repository.postgres.js';
import { ID_PLATAFORMA_EUNENEM } from '../../src/index.js';
import { NoopLogger } from '../../src/observability/noop-logger.js';
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.js';

let rig: TestDatabase;
const id = randomUUID();
const token = randomUUID();
const otherUserId = randomUUID();
const email = `sugestao-${id}@example.com`;
const authService = new AuthServiceMemoria();

function caller(admin = false, authenticated = true) {
  const deps = {
    db: rig.db,
    authService,
    usuarioRepository: new UsuarioRepositoryPostgres(rig.db),
    sessionCookieName: 'better-auth.session_token',
    adminAllowedEmails: new Set(admin ? [email] : []),
    observability: { logger: new NoopLogger() },
  } as unknown as ServerDeps;
  return appRouter.createCaller({
    deps,
    headers: new Headers(authenticated ? { cookie: `better-auth.session_token=${token}` } : {}),
    resHeaders: new Headers(),
  });
}

beforeAll(async () => {
  rig = await createTestDatabase();
  await rig.db
    .insertInto('usuarios')
    .values({
      id,
      id_plataforma: ID_PLATAFORMA_EUNENEM,
      id_conta: randomUUID(),
      email,
      nome_exibicao: 'Pessoa Teste',
      slug: `sugestao-${id.slice(0, 8)}`,
    })
    .execute();
  authService.seedSession({
    token: token as never,
    idUsuario: id as never,
    expiraEm: new Date(Date.now() + 3600000),
  });
});
afterAll(async () => {
  if (rig) {
    await rig.db.deleteFrom('usuarios').where('id', 'in', [id, otherUserId]).execute();
    await rig.db.deleteFrom('rate_limit').where('key', '=', `sugestoes:usuario:${id}`).execute();
    await rig.teardown();
  }
});

describe('suggestions — real router, session adapter and Postgres', () => {
  it('requires session for submission and admin session for list/read mutations', async () => {
    await expect(
      caller(false, false).sugestoes.enviar({ texto: 'Minha ideia', contexto: '/' }),
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'Entre na sua conta para enviar uma crítica ou sugestão.',
    });
    for (const [c, code] of [
      [caller(false, false), 'UNAUTHORIZED'],
      [caller(), 'FORBIDDEN'],
    ] as const) {
      await expect(c.admin.sugestoes.listar({})).rejects.toMatchObject({ code });
      await expect(c.admin.sugestoes.marcarLida({ id: randomUUID() })).rejects.toMatchObject({
        code,
      });
    }
  });
  it('rejects short Unicode text cleanly and hides suggestions from another platform', async () => {
    await expect(
      caller().sugestoes.enviar({ texto: '😀😀😀', contexto: '/' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await rig.db
      .insertInto('usuarios')
      .values({
        id: otherUserId,
        id_plataforma: randomUUID(),
        id_conta: randomUUID(),
        email: `other-${otherUserId}@example.com`,
        nome_exibicao: 'Outra plataforma',
        slug: `other-${otherUserId.slice(0, 8)}`,
      })
      .execute();
    const otherSuggestionId = randomUUID();
    await rig.db
      .insertInto('sugestoes')
      .values({
        id: otherSuggestionId,
        id_usuario: otherUserId,
        texto: 'Outra plataforma',
        contexto: '/',
      })
      .execute();
    const admin = caller(true).admin.sugestoes;
    expect((await admin.listar({})).itens.some((row) => row.id === otherSuggestionId)).toBe(false);
    await expect(admin.marcarLida({ id: otherSuggestionId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(
      (
        await rig.db
          .selectFrom('sugestoes')
          .select('lida_em')
          .where('id', '=', otherSuggestionId)
          .executeTakeFirstOrThrow()
      ).lida_em,
    ).toBeNull();
  });
  it('persists author/context/time, lists newest first, marks read idempotently, rate limits', async () => {
    const c = caller();
    for (const texto of ['Primeira ideia', 'Segunda ideia', 'Terceira ideia']) {
      await c.sugestoes.enviar({ texto: `  ${texto}  `, contexto: '/campanhas' });
    }
    await expect(
      c.sugestoes.enviar({ texto: 'Quarta ideia', contexto: '/' }),
    ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    const rows = await rig.db
      .selectFrom('sugestoes')
      .selectAll()
      .where('id_usuario', '=', id)
      .orderBy('criada_em', 'desc')
      .execute();
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      texto: 'Terceira ideia',
      contexto: '/campanhas',
      id_usuario: id,
      lida_em: null,
    });
    expect(rows[0]?.criada_em).toBeInstanceOf(Date);
    const admin = caller(true).admin.sugestoes;
    const lista = await admin.listar({});
    expect(lista.itens.filter((r) => r.email === email).map((r) => r.texto)).toEqual([
      'Terceira ideia',
      'Segunda ideia',
      'Primeira ideia',
    ]);
    const first = rows[0];
    if (!first) throw new Error('missing persisted suggestion');
    await admin.marcarLida({ id: first.id });
    const read = await rig.db
      .selectFrom('sugestoes')
      .select('lida_em')
      .where('id', '=', first.id)
      .executeTakeFirstOrThrow();
    expect(read.lida_em).toBeInstanceOf(Date);
    await admin.marcarLida({ id: first.id });
    expect(
      await rig.db
        .selectFrom('sugestoes')
        .select('lida_em')
        .where('id', '=', first.id)
        .executeTakeFirstOrThrow(),
    ).toEqual(read);
    await expect(admin.marcarLida({ id: randomUUID() })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});
