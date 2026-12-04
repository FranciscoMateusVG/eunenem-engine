/**
 * Synthetic Resgates 1.0 snapshot at production scale (aperture-vi6zx):
 * ~20.5k beneficiaries / ~369k payments, of which only 126 keep a saldo > 0
 * (80 a pagar, 46 em revisão) — the same shape as the real import. Everyone
 * else was fully transferred by the legacy system (quitado, saldo 0).
 * Synthetic only: no real names, documents or bank data.
 */
import type {
  PagamentoLegado,
  PedidoLegado,
  VinculoLegado,
} from '../../apps/eunenem-server/server/legado-resgates/classificar.js';
import type { LeituraLegado } from '../../apps/eunenem-server/server/legado-resgates/importar.js';
import {
  contaSintetica,
  leituraSintetica,
  pagamentoSintetico,
  perfilSintetico,
} from './legado-read-model-seed.js';

export const ESCALA_REAL = {
  perfis: 20_516,
  pagamentosPorPerfil: 18,
  aPagar: 80,
  emRevisaoComSaldo: 46,
} as const;

/** First profile id; a_pagar profiles come first, then em_revisao, then quitado. */
export const PRIMEIRO_PERFIL = 100_000;

/** a_pagar: requested, never paid by the legacy system. em_revisao: never requested,
 * one payment with an unknown status (saldo > 0). quitado: fully transferred (saldo 0). */
function papel(i: number): 'a_pagar' | 'em_revisao' | 'quitado' {
  if (i < ESCALA_REAL.aPagar) return 'a_pagar';
  return i < ESCALA_REAL.aPagar + ESCALA_REAL.emRevisaoComSaldo ? 'em_revisao' : 'quitado';
}

export function leituraEscalaReal(): LeituraLegado {
  const pagamentos: PagamentoLegado[] = [];
  const pedidos: PedidoLegado[] = [];
  const vinculos: VinculoLegado[] = [];
  const perfis = [];
  const contas = [];
  for (let i = 0; i < ESCALA_REAL.perfis; i++) {
    const profileId = PRIMEIRO_PERFIL + i;
    const p = papel(i);
    perfis.push(
      perfilSintetico(profileId, `Bebê ${profileId} Sintético`, `Mae.${profileId}@Example.test`),
    );
    if (i % 3 !== 0) contas.push(contaSintetica(profileId));
    const ids = Array.from({ length: ESCALA_REAL.pagamentosPorPerfil }, (_, j) => {
      const id = pagamentos.length + 1;
      pagamentos.push(
        pagamentoSintetico({
          familia: 'nova',
          id,
          profileId,
          criadoEm: `20${18 + (j % 7)}-0${1 + (j % 9)}-1${j % 10} 10:00:00`,
          presente: `Presente sintético ${j}`,
          presenteador: `Convidado ${id}`,
          ...(p === 'em_revisao' && j === 0 ? { paymentStatus: 3 } : {}),
        }),
      );
      return id;
    });
    if (p === 'em_revisao') continue;
    const pedidoId = pedidos.length + 1;
    pedidos.push({
      familia: 'nova',
      id: pedidoId,
      profileId,
      amount: 9000 * ids.length,
      fee: 367,
      status: p === 'a_pagar' ? 'confirmed' : 'transferred',
      platform: 'none',
      criadoEm: '2025-03-11 09:00:00',
      modificadoEm: '2025-03-12 09:00:00',
    });
    for (const pagamentoId of ids) vinculos.push({ familia: 'nova', pedidoId, pagamentoId });
  }
  return leituraSintetica({ pagamentos, pedidos, vinculos, perfis, contas });
}
