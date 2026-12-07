// aperture-s7njl — "Conciliar com extrato" (incident 07/12: an Inter cob was
// PAID — the statement carried our txid — while GET /cob kept answering
// ATIVA, so the reconciler rejected it).
//
// Two faces, inside PagamentoCard next to the estorno block:
//
//   rejeitado (Inter PIX, ATIVA_EXPIRADA*) → one button + one confirm. The
//       server reads the Inter statement itself and approves ONLY on a credit
//       with this payment's txid and exact amount; otherwise it reports why
//       and the payment stays rejected.
//   aprovado from the statement → the audit strip (who/when/E2E).
//
// This component holds ZERO money rules: no typed evidence, no attestation —
// the request carries only the payment id.

import { useState } from "react";
import {
  type ConciliarComExtratoResult,
  useConciliacaoExtrato,
  useConciliarComExtrato,
} from "./pagamentosActions.js";
import type { PagamentoDTO } from "./PagamentosList.js";
import { formatBRL } from "@/lib/formatBRL.js";

const STATUS_BRUTO_RECUPERAVEL = new Set(["ATIVA_EXPIRADA", "ATIVA_EXPIRADA_EXTRATO_INCONCLUSIVO"]);

type Resultado = ConciliarComExtratoResult["resultados"][number];

export function conciliacaoResultCopy(r: Resultado): { text: string; tone: "ok" | "warn" | "err" } {
  switch (r.resultado) {
    case "aprovado":
      return { text: "Crédito encontrado no extrato — pagamento aprovado.", tone: "ok" };
    case "ja_aprovado":
      return { text: "Este pagamento já está aprovado. Nada foi alterado.", tone: "ok" };
    case "sem_credito":
      return {
        text: "O extrato Inter não tem crédito com o txid e o valor deste pagamento. Ele continua rejeitado.",
        tone: "warn",
      };
    case "inconclusivo":
      return {
        text:
          r.motivo === "extrato_indisponivel"
            ? "O extrato Inter não respondeu (limite de consultas ou indisponível). Nada foi alterado; tente de novo em alguns minutos."
            : "O extrato tem um lançamento com este txid que não confere (valor, horário, duplicidade ou débito relacionado). Nada foi alterado; investigue manualmente.",
        tone: "warn",
      };
    case "inelegivel":
      return { text: "Este pagamento não é elegível para conciliação por extrato.", tone: "err" };
    case "nao_encontrado":
      return { text: "Pagamento não encontrado.", tone: "err" };
    case "proibido":
      return { text: "Pagamento de outra plataforma.", tone: "err" };
    default:
      return {
        text: "Não foi possível concluir. Consulte o estado do pagamento antes de tentar de novo.",
        tone: "err",
      };
  }
}

const TONE: Record<"ok" | "warn" | "err", string> = {
  ok: "border-emerald-300 bg-emerald-50 text-emerald-800",
  warn: "border-amber-300 bg-amber-50 text-amber-800",
  err: "border-red-300 bg-red-50 text-red-800",
};

export function ConciliarExtratoBlock({ pagamento }: { pagamento: PagamentoDTO }) {
  const [confirmando, setConfirmando] = useState(false);
  const conciliar = useConciliarComExtrato();
  const transacao = pagamento.transacaoExterna;
  const recuperavel =
    pagamento.status === "rejeitado" &&
    transacao?.provedor === "inter" &&
    STATUS_BRUTO_RECUPERAVEL.has(transacao.statusBruto ?? "");
  const conciliadoPorExtrato =
    pagamento.status === "aprovado" && transacao?.statusBruto === "EXTRATO_CREDITO";
  const auditoria = useConciliacaoExtrato(pagamento.id, { enabled: conciliadoPorExtrato });
  // Approved from the statement but the ledger never got written (bookkeeping
  // failed after the approval committed): the same click replays the
  // finalizer server-side without approving twice.
  const reparavel = conciliadoPorExtrato && pagamento.lancamentos.length === 0;
  const acionavel = recuperavel || reparavel;

  if (!recuperavel && !conciliadoPorExtrato) return null;

  const resultado = conciliar.data?.resultados[0] ?? null;
  const copy = resultado ? conciliacaoResultCopy(resultado) : null;
  const registro = auditoria.data?.conciliacao ?? null;

  return (
    <div className="space-y-2 border-t border-line pt-4" data-testid="conciliar-extrato-block">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-ink-mute">
          extrato inter
        </span>
        {acionavel && !confirmando && (
          <button
            type="button"
            onClick={() => setConfirmando(true)}
            disabled={conciliar.isPending}
            className="inline-flex items-center gap-2 rounded-md border border-emerald-300 bg-emerald-50 px-4 py-2 font-mono text-[12px] uppercase tracking-[0.14em] text-emerald-800 transition-colors hover:bg-emerald-100 focus:outline-none focus:ring-2 focus:ring-emerald-300 disabled:opacity-50"
          >
            {reparavel ? "Concluir conciliação" : "Conciliar com extrato"}
          </button>
        )}
      </div>

      {acionavel && confirmando && (
        <div className="space-y-3 rounded-md border border-line bg-paper p-4" role="group">
          <p className="text-[13px] leading-relaxed text-ink-soft">
            O servidor vai consultar o extrato Inter e aprovar este pagamento de{" "}
            <strong className="font-mono tabular-nums text-ink">
              {formatBRL(pagamento.intencao.amountCents)}
            </strong>{" "}
            somente se houver um crédito com o txid e o valor exatos. Caso contrário, nada muda.
          </p>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setConfirmando(false)}
              disabled={conciliar.isPending}
              className="inline-flex items-center gap-2 rounded-md border border-stone-300 bg-stone-50 px-4 py-2 font-mono text-[12px] uppercase tracking-[0.14em] text-stone-700 transition-colors hover:bg-stone-100 disabled:opacity-50"
            >
              cancelar
            </button>
            <button
              type="button"
              onClick={() =>
                conciliar.mutate(
                  { idsPagamento: [pagamento.id] },
                  { onSettled: () => setConfirmando(false) },
                )
              }
              disabled={conciliar.isPending}
              className="inline-flex items-center gap-2 rounded-md border border-emerald-300 bg-emerald-50 px-4 py-2 font-mono text-[12px] uppercase tracking-[0.14em] text-emerald-800 transition-colors hover:bg-emerald-100 disabled:opacity-50"
            >
              {conciliar.isPending ? "consultando extrato…" : "confirmar"}
            </button>
          </div>
        </div>
      )}

      {copy && (
        <p
          role="status"
          className={`rounded-md border px-3 py-2 font-mono text-[11px] ${TONE[copy.tone]}`}
          data-testid="conciliar-extrato-result"
        >
          {copy.text}
        </p>
      )}
      {conciliar.error && (
        <p role="alert" className="font-mono text-[11px] text-red-700">
          {conciliar.error.message === "extrato_nao_configurado"
            ? "A leitura do extrato Inter não está configurada neste ambiente."
            : "Não foi possível concluir. Consulte o estado do pagamento antes de tentar de novo."}
        </p>
      )}

      {registro && (
        <dl
          className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1 font-mono text-[11px] text-ink-soft"
          data-testid="conciliar-extrato-auditoria"
        >
          <dt className="text-ink-mute">aprovado por</dt>
          <dd>{registro.origem === "admin" ? registro.atorEmail : "reconciliador automático"}</dd>
          <dt className="text-ink-mute">em</dt>
          <dd>{new Date(registro.conciliadoEm).toLocaleString("pt-BR")}</dd>
          <dt className="text-ink-mute">e2e</dt>
          <dd className="break-all">{registro.e2eId}</dd>
          <dt className="text-ink-mute">crédito no extrato</dt>
          <dd>{new Date(registro.creditadoEm).toLocaleString("pt-BR")}</dd>
        </dl>
      )}
    </div>
  );
}
