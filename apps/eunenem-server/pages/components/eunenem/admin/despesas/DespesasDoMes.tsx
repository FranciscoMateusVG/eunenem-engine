import type { ReactNode } from "react";
import { formatBRL } from "@/lib/formatBRL";
import { mesAnterior, mesSeguinte } from "@/lib/despesasMes";
import { nomeMes } from "@/lib/receitaPainel";
import { addDays, formatLocalDate } from "@/lib/receitaPeriodo";
import { Amostra, capitalizar, MONO } from "../receita/ReceitaPainel";
import { formatInstante } from "../receita/types";
import {
  COR_INTER,
  COR_MANUAL,
  COR_STRIPE,
  plural,
  resumoCobertura,
  resumoManuais,
  valorDoPeriodo,
} from "./DespesasPainel";
import type { DespesasMesData } from "./types";

/**
 * Despesas de UM mês, discriminadas (aperture-r6725).
 *
 * Tudo vem de UMA resposta de `admin.despesas.mes`. Os subtotais e o total
 * são o `resumo` do servidor — o mesmo cálculo da barra "Por mês" — e usam a
 * mesma semântica do painel: período com tarifa pendente/falha mostra o
 * subtotal observado marcado como tal, nunca R$ 0.
 *
 * Tarifas: data do débito (SP) e pagamento vinculado (link para o detalhe).
 * Pagamentos sem tarifa observada aparecem pela data do pagamento, com o
 * status (pendente / falha / sem tarifa – franquia Inter).
 */

type Tarifa = DespesasMesData["stripe"]["tarifas"][number];
type SemTarifa = DespesasMesData["stripe"]["semTarifa"][number];
type Serie = "stripe" | "inter" | "manual" | "total";

const STATUS_SEM_TARIFA: Record<SemTarifa["status"], string> = {
  pending: "pendente",
  failed: "falha",
  no_fee: "sem tarifa – franquia",
};

function rotuloMes(mes: string): string {
  return `${capitalizar(nomeMes(`${mes}-01`))} ${mes.slice(0, 4)}`;
}

function idCurto(id: string): string {
  return id.slice(0, 8);
}

function LinkPagamento({ id }: { id: string }) {
  return (
    <a
      href={`/admin/pagamento/${id}`}
      data-testid="despesas-mes-pagamento"
      className="font-mono text-[12px] text-ink underline decoration-ink-mute underline-offset-2 hover:decoration-ink"
      title={id}
    >
      {idCurto(id)}
    </a>
  );
}

function Valor({ resumo, serie }: { resumo: DespesasMesData["resumo"]; serie: Serie }) {
  const { valor, marca } = valorDoPeriodo(resumo, serie);
  return (
    <span className="tabular-nums">
      {valor}
      {marca ? <span className="ml-1 text-[11px] font-normal text-ink-soft">{marca}</span> : null}
    </span>
  );
}

const CELULA = "px-2 py-2 align-baseline first:pl-0 last:pr-0";

function Tabela({
  cabecalho,
  vazio,
  children,
}: {
  cabecalho: readonly string[];
  vazio: string | null;
  children: ReactNode;
}) {
  if (vazio) return <p className="text-[13px] text-ink-mute">{vazio}</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[480px] border-collapse text-[13px] text-ink">
        <thead>
          <tr className="border-b border-line text-left font-mono text-[11px] text-ink-mute">
            {cabecalho.map((c, i) => (
              <th
                key={c}
                scope="col"
                className={`${CELULA} font-normal ${i === cabecalho.length - 2 ? "text-right" : ""}`}
              >
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

function Categoria({
  testId,
  titulo,
  cor,
  resumo,
  serie,
  detalhe,
  children,
}: {
  testId: string;
  titulo: string;
  cor: string;
  resumo: DespesasMesData["resumo"];
  serie: Serie;
  detalhe: string;
  children: ReactNode;
}) {
  return (
    <section data-testid={testId} className="flex flex-col gap-2 border-t border-line pt-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="flex items-center gap-1.5 text-[14px] font-semibold tracking-normal! text-ink">
          <Amostra cor={cor} />
          {titulo}
        </h3>
        <p data-testid={`${testId}-subtotal`} className="text-[14px] font-semibold text-ink">
          <span className="mr-2 font-mono text-[11px] font-normal text-ink-mute">subtotal</span>
          <Valor resumo={resumo} serie={serie} />
        </p>
      </div>
      <p className="text-[11px] text-ink-mute">{detalhe}</p>
      {children}
    </section>
  );
}

function LinhasProvedor({
  tarifas,
  semTarifa,
}: {
  tarifas: readonly Tarifa[];
  semTarifa: readonly SemTarifa[];
}) {
  return (
    <>
      {tarifas.map((t) => (
        <tr key={t.id} data-testid="despesas-mes-tarifa" className="border-b border-line/60">
          <td className={`${CELULA} whitespace-nowrap tabular-nums`}>
            {formatInstante(t.ocorridaEm)}
          </td>
          <td className={CELULA}>
            {t.idPagamento ? <LinkPagamento id={t.idPagamento} /> : "—"}
            {t.pagamentoDia ? (
              <span className="ml-2 text-[11px] text-ink-mute">
                pago {formatLocalDate(t.pagamentoDia)}
              </span>
            ) : null}
          </td>
          <td className={`${CELULA} text-right tabular-nums`}>{formatBRL(t.valorCents)}</td>
          <td className={`${CELULA} text-ink-soft`}>confirmada</td>
        </tr>
      ))}
      {semTarifa.map((p) => (
        <tr
          key={p.idPagamento}
          data-testid="despesas-mes-sem-tarifa"
          data-status={p.status}
          className="border-b border-line/60 text-ink-soft"
        >
          <td className={`${CELULA} whitespace-nowrap tabular-nums`}>
            {formatLocalDate(p.dia)}
            <span className="ml-1 text-[11px] text-ink-mute">(pagamento)</span>
          </td>
          <td className={CELULA}>
            <LinkPagamento id={p.idPagamento} />
          </td>
          <td className={`${CELULA} text-right tabular-nums text-ink-mute`}>
            {p.status === "no_fee" ? formatBRL(0) : "—"}
          </td>
          <td className={CELULA}>{STATUS_SEM_TARIFA[p.status]}</td>
        </tr>
      ))}
    </>
  );
}

function Navegacao({
  mes,
  limites,
  onMudarMes,
}: Pick<DespesasMesData, "mes" | "limites"> & { onMudarMes: (mes: string) => void }) {
  const anterior = mesAnterior(mes);
  const seguinte = mesSeguinte(mes);
  const podeVoltar = anterior >= limites.primeiroMes;
  const podeAvancar = seguinte <= limites.ultimoMes;
  const botao =
    "rounded-md border border-line px-3 py-1.5 font-mono text-[12px] text-ink enabled:hover:bg-pink-soft/30 disabled:cursor-not-allowed disabled:text-ink-mute disabled:opacity-60";
  return (
    <nav aria-label="Escolher mês" className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        data-testid="despesas-mes-anterior"
        disabled={!podeVoltar}
        onClick={() => onMudarMes(anterior)}
        className={botao}
      >
        ‹ {nomeMes(`${anterior}-01`)}
      </button>
      <button
        type="button"
        data-testid="despesas-mes-seguinte"
        disabled={!podeAvancar}
        onClick={() => onMudarMes(seguinte)}
        className={botao}
      >
        {nomeMes(`${seguinte}-01`)} ›
      </button>
      {mes !== limites.ultimoMes ? (
        <button
          type="button"
          data-testid="despesas-mes-atual"
          onClick={() => onMudarMes(limites.ultimoMes)}
          className={botao}
        >
          mês atual
        </button>
      ) : null}
    </nav>
  );
}

export function DespesasDoMes({
  data,
  onMudarMes,
  atualizando = false,
}: {
  data: DespesasMesData;
  onMudarMes: (mes: string) => void;
  /** Mostrando o mês anterior enquanto o novo carrega. */
  atualizando?: boolean;
}) {
  const { resumo, stripe, inter, manuais, naoVinculadas } = data;
  const corrente = data.mes === data.limites.ultimoMes;
  const vazioProvedor = (p: typeof stripe, meio: string) =>
    p.tarifas.length + p.semTarifa.length === 0 ? `nenhum pagamento com ${meio} no mês` : null;
  return (
    <section
      id="despesas-mes"
      data-testid="despesas-mes-detalhe"
      data-mes={data.mes}
      aria-label={`Despesas de ${rotuloMes(data.mes)}`}
      aria-busy={atualizando}
      className={`flex flex-col gap-4 rounded-lg border border-line px-4 py-5 sm:px-6 ${
        atualizando ? "opacity-60" : ""
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-[16px] font-semibold tracking-normal! text-ink">
            Despesas de {rotuloMes(data.mes)}
            {corrente ? <span className="ml-2 font-normal text-ink-soft">(em andamento)</span> : null}
          </h2>
          <span className={MONO}>
            {formatLocalDate(resumo.de)} – {formatLocalDate(addDays(resumo.ate, -1))} · tarifas pela
            data do débito · horário de São Paulo
          </span>
        </div>
        <Navegacao mes={data.mes} limites={data.limites} onMudarMes={onMudarMes} />
      </div>

      <Categoria
        testId="despesas-mes-stripe"
        titulo="Stripe (cartão)"
        cor={COR_STRIPE.forte}
        resumo={resumo}
        serie="stripe"
        detalhe={resumoCobertura(resumo.cobertura.stripe, "cartão")}
      >
        <Tabela
          cabecalho={["Débito", "Pagamento", "Valor", "Status"]}
          vazio={vazioProvedor(stripe, "cartão")}
        >
          <LinhasProvedor tarifas={stripe.tarifas} semTarifa={stripe.semTarifa} />
        </Tabela>
      </Categoria>

      <Categoria
        testId="despesas-mes-inter"
        titulo="Inter (PIX)"
        cor={COR_INTER.forte}
        resumo={resumo}
        serie="inter"
        detalhe={resumoCobertura(resumo.cobertura.inter, "PIX")}
      >
        <Tabela
          cabecalho={["Débito", "Pagamento", "Valor", "Status"]}
          vazio={vazioProvedor(inter, "PIX")}
        >
          <LinhasProvedor tarifas={inter.tarifas} semTarifa={inter.semTarifa} />
        </Tabela>
      </Categoria>

      <Categoria
        testId="despesas-mes-manuais"
        titulo="Recorrentes/manuais"
        cor={COR_MANUAL.forte}
        resumo={resumo}
        serie="manual"
        detalhe={resumoManuais(resumo.cobertura.manual)}
      >
        <Tabela
          cabecalho={["Data", "Despesa", "Valor", "Observação"]}
          vazio={manuais.length === 0 ? "nenhum lançamento no mês" : null}
        >
          {manuais.map((m) => (
            <tr
              key={`${m.despesaId}-${m.dia}`}
              data-testid="despesas-mes-manual"
              className="border-b border-line/60"
            >
              <td className={`${CELULA} whitespace-nowrap tabular-nums`}>
                {formatLocalDate(m.dia)}
              </td>
              <td className={CELULA}>
                {m.nome}
                <span className="ml-2 text-[11px] text-ink-mute">
                  {[m.categoria, m.recorrencia === "mensal" ? "recorrente" : "única"]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </td>
              <td className={`${CELULA} text-right tabular-nums`}>{formatBRL(m.valorCents)}</td>
              <td className={`${CELULA} text-ink-soft`}>
                {m.nota ? `valor corrigido: ${m.nota}` : ""}
              </td>
            </tr>
          ))}
        </Tabela>
      </Categoria>

      <div
        data-testid="despesas-mes-total"
        className="flex flex-wrap items-baseline justify-between gap-3 border-t-2 border-ink/20 pt-4"
      >
        <span className="text-[14px] font-semibold text-ink">Total do mês</span>
        <span className="text-[20px] font-semibold tracking-[-0.01em] text-ink">
          <Valor resumo={resumo} serie="total" />
        </span>
      </div>

      {naoVinculadas.length > 0 ? (
        <details data-testid="despesas-mes-nao-vinculadas" className="text-[12px] text-ink-soft">
          <summary className="cursor-pointer">
            Não vinculadas a pagamento: {plural(naoVinculadas.length, "tarifa", "tarifas")} ·{" "}
            {formatBRL(resumo.naoVinculadas.cents)} (fora do total)
          </summary>
          <ul className="mt-2 flex flex-col gap-1">
            {naoVinculadas.map((t) => (
              <li key={t.id} className="tabular-nums">
                {formatInstante(t.ocorridaEm)} · {t.provedor === "stripe" ? "Stripe" : "Inter"} ·{" "}
                {formatBRL(t.valorCents)}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
