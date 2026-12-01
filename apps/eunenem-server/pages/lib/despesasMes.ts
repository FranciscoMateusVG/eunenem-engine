// aperture-r6725 — mês do detalhe de Despesas (módulo puro, sem I/O).
//
// O mês viaja como "YYYY-MM" na query string (`?mes=`), para o link abrir
// direto no mês. O default é o mês corrente em São Paulo (o do card "Mês
// atual"). Mês futuro não existe (o servidor também recusa).

import { isMes, mesAnterior, mesAtualSP } from "./notaFiscalMes.js";

export { mesAnterior };

export function mesSeguinte(mes: string): string {
  const ano = Number(mes.slice(0, 4));
  const numero = Number(mes.slice(5, 7));
  return numero === 12 ? `${ano + 1}-01` : `${ano}-${String(numero + 1).padStart(2, "0")}`;
}

/** `?mes=` válido e não futuro; qualquer outra coisa cai no mês corrente. */
export function mesDespesasFromSearch(search: string, now: Date): string {
  const atual = mesAtualSP(now);
  const mes = new URLSearchParams(search).get("mes") ?? "";
  return isMes(mes) && mes <= atual ? mes : atual;
}

/** Mantém os outros parâmetros da URL; só troca `mes`. */
export function searchComMes(search: string, mes: string): string {
  const params = new URLSearchParams(search);
  params.set("mes", mes);
  return `?${params.toString()}`;
}
