// aperture-gjx7j — "Resgates 1.0": client-side view of `admin.usuarios.legado.resgates`.
//
// Types come from AppRouter so the UI tracks the server contract. Labels and
// glosses below only RENDER server-declared statuses/motivos; balances are the
// server's numbers (no client-side money math beyond parsing the typed value).

import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../../../server/trpc/router.js";

type Outputs = inferRouterOutputs<AppRouter>["admin"]["usuarios"]["legado"]["resgates"];
export type PaginaResgatesLegado = Outputs["listar"];
export type ItemResgateLegado = PaginaResgatesLegado["items"][number];
export type DetalheResgateLegado = Outputs["detalhe"];
export type StatusResgateLegado = ItemResgateLegado["status"];

export const STATUS_RESGATE_LEGADO: Record<
  StatusResgateLegado,
  { label: string; gloss: string; tone: "warn" | "plum" | "lilac" | "green" | "mute" }
> = {
  em_revisao: {
    label: "Em revisão",
    gloss: "ambiguidade de dinheiro no legado; registro bloqueado até revisão",
    tone: "warn",
  },
  a_pagar: {
    label: "Solicitado, a pagar",
    gloss: "a mãe pediu o resgate no 1.0 e ele não consta como transferido",
    tone: "plum",
  },
  disponivel_nao_solicitado: {
    label: "Disponível, sem solicitação",
    gloss: "pagamento disponível no 1.0 que nunca foi pedido",
    tone: "lilac",
  },
  quitado: {
    label: "Quitado",
    gloss: "transferido no 1.0 ou registrado aqui até zerar o saldo",
    tone: "green",
  },
  sem_saldo: { label: "Sem saldo", gloss: "só pagamentos pendentes, estornados ou aguardando", tone: "mute" },
};

export const STATUS_ORDEM: StatusResgateLegado[] = [
  "em_revisao",
  "a_pagar",
  "disponivel_nao_solicitado",
  "quitado",
  "sem_saldo",
];

export const CLASSE_PAGAMENTO: Record<string, string> = {
  disponivel_nao_solicitado: "Disponível, sem solicitação",
  solicitado: "Solicitado",
  transferido: "Transferido no 1.0",
  em_revisao: "Em revisão",
  aguardando_liberacao: "Aguardando liberação",
  aguardando_pagamento: "Aguardando pagamento",
  estornado: "Estornado",
};

/**
 * Payment class label; "aguardando liberação" says whether the import counted it
 * into the balance (REGRA_AGUARDANDO_LIBERACAO, server-side) or left it out.
 */
export function classePagamentoLabel(p: { classe: string; aguardandoContado: boolean }): string {
  if (p.classe === "aguardando_liberacao") {
    return p.aguardandoContado
      ? "Aguardando liberação · entra no saldo"
      : "Aguardando liberação (antigo) · não entra no saldo";
  }
  return CLASSE_PAGAMENTO[p.classe] ?? p.classe;
}

const MOTIVOS: Record<string, string> = {
  duplicado_entre_familias: "mesmo pagamento nas duas tabelas do 1.0",
  provedor_duplicado: "mesmo ID de provedor em mais de um pagamento",
  pagamento_reatribuido: "pagamento mudou de perfil entre snapshots",
  valores_inconsistentes: "valores do pagamento inconsistentes (negativo, líquido > bruto ou sentinela inválida)",
  item_nao_disponivel_em_pedido: "pedido com item ainda não disponível (aguardando pagamento/liberação)",
  item_inexistente: "pedido aponta para pagamento inexistente",
  snapshot_mudou_apos_registro:
    "valores mudaram desde um registro feito em snapshot anterior; reconcilie corrigindo o registro",
  item_estornado_em_pedido: "item estornado dentro de um pedido",
  status_pagamento_desconhecido: "status de pagamento desconhecido",
  pago_parcial: "pago parcialmente (amount_paid > 0)",
  boleto_oculto_no_legado: "boleto antigo que o 1.0 escondia da mãe",
  multiplos_pedidos: "pagamento em mais de um pedido",
  pedido_inexistente: "pedido vinculado não existe",
  pedido_de_outro_profile: "pedido de outro perfil",
  pedido_sem_itens: "pedido sem itens",
  item_em_revisao: "pedido com item em revisão",
  taxa_divergente: "taxa do pedido diferente de R$ 3,67",
  divergencia_valor_pedido: "valor do pedido ≠ soma dos itens",
  pedido_em_revisao: "pedido em revisão",
  ausente_no_snapshot_ativo: "não consta no snapshot ativo, mas tem registros",
  registrado_excede_saldo: "registrado acima do saldo do snapshot ativo",
};

/** Human label for a server motivo; unknown codes render verbatim. */
export function motivoLabel(code: string): string {
  if (MOTIVOS[code]) return MOTIVOS[code];
  const pedido = /^pedido_(.+)$/.exec(code);
  return pedido ? `pedido com status “${pedido[1]}”` : code;
}

/**
 * Parses a typed BRL amount into integer cents. Accepts "1.234,56", "1234,56",
 * "1234.56" and "1234". Returns null for anything ambiguous or non-positive.
 */
export function parseValorCents(texto: string): number | null {
  const t = texto.trim().replace(/^R\$\s*/, "");
  let normal: string;
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(t)) normal = t.replace(/\./g, "").replace(",", ".");
  else if (/^\d+(,\d{1,2})?$/.test(t)) normal = t.replace(",", ".");
  else if (/^\d+(\.\d{1,2})?$/.test(t)) normal = t;
  else return null;
  const [inteiro = "0", frac = ""] = normal.split(".");
  const cents = Number(inteiro) * 100 + Number(frac.padEnd(2, "0"));
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
}

export interface RegistroForm {
  valor: string;
  dataEfetiva: string;
  referenciaBancaria: string;
  motivo: string;
}

/** First blocking problem with the form, or null when it can go to confirmation. */
export function problemaRegistro(form: RegistroForm, saldoCents: number, hoje: string): string | null {
  const cents = parseValorCents(form.valor);
  if (cents === null) return "Informe um valor válido em reais (ex.: 150,00).";
  if (cents > saldoCents) return "O valor excede o saldo.";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(form.dataEfetiva)) return "Informe a data efetiva.";
  if (form.dataEfetiva > hoje) return "A data efetiva não pode ser futura.";
  if (form.referenciaBancaria.trim() === "") return "A referência bancária é obrigatória.";
  if (form.motivo.trim() === "") return "O motivo é obrigatório.";
  return null;
}

/** Fresh idempotency key; one per opened form, reused across retries of that form. */
export function novaChave(): string {
  return globalThis.crypto.randomUUID();
}
