import { randomUUID } from 'node:crypto';
import { initTRPC, TRPCError } from '@trpc/server';
import { z } from 'zod/v4';
import type { TrpcContext } from './context.js';
import { enforceRateLimit } from './rate-limit.js';
import { resolverUsuarioAutenticado, SessaoNaoAutenticadaError } from './session-resolver.js';

const t = initTRPC.context<TrpcContext>().create();

// Store only local pathnames: no query strings, fragments, tokens or external URLs.
export const sugestaoInput = z.object({
  texto: z.string().trim().min(5, 'Escreva pelo menos 5 caracteres.').max(2000, 'Use até 2.000 caracteres.')
    .refine((texto) => Array.from(texto).length >= 5, 'Escreva pelo menos 5 caracteres.'),
  contexto: z.string().max(500).regex(/^\/(?!\/)[^?#\\\s]*$/),
});

export const sugestoesRouter = t.router({
  enviar: t.procedure.input(sugestaoInput).mutation(async ({ ctx, input }) => {
    let usuario;
    try {
      ({ usuario } = await resolverUsuarioAutenticado(ctx.deps, ctx.headers));
    } catch (error) {
      if (error instanceof SessaoNaoAutenticadaError) {
        throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Entre na sua conta para enviar uma crítica ou sugestão.' });
      }
      throw error;
    }
    await enforceRateLimit(ctx.deps.db, {
      key: `sugestoes:usuario:${usuario.id}`, max: 3, windowMs: 60 * 60 * 1000,
    });
    await ctx.deps.db.insertInto('sugestoes').values({
      id: randomUUID(), id_usuario: usuario.id, texto: input.texto, contexto: input.contexto,
    }).execute();
    return { ok: true };
  }),
});
