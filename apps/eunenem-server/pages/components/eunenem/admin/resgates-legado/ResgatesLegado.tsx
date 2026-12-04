// aperture-gjx7j — "Resgates 1.0" render components. Pure renderers plus the
// two small forms; data/mutations live in AdminResgatesLegadoPage.

import { type ReactNode, useEffect, useRef, useState } from "react";
import { formatBRL } from "@/lib/formatBRL";
import {
  classePagamentoLabel,
  type DetalheResgateLegado,
  motivoLabel,
  novaChave,
  type PaginaResgatesLegado,
  parseValorCents,
  problemaRegistro,
  type RegistroForm,
  STATUS_ORDEM,
  STATUS_RESGATE_LEGADO,
  type StatusResgateLegado,
} from "./contract";

const label = "font-mono text-[10.5px] uppercase tracking-[0.14em] text-ink-mute";
const input =
  "min-h-[44px] w-full rounded-md border border-line bg-paper px-3 py-2 text-[13px] text-ink focus:border-lilac focus:outline-none focus:ring-2 focus:ring-lilac-soft";
const button =
  "min-h-[44px] rounded-md border border-line bg-paper px-4 py-2 font-mono text-[11px] uppercase tracking-[0.14em] text-ink-soft transition-colors hover:bg-cream-2/60 hover:text-plum disabled:cursor-not-allowed disabled:opacity-40";
const primary =
  "min-h-[44px] rounded-md border border-plum bg-plum px-4 py-2 font-mono text-[11px] uppercase tracking-[0.14em] text-paper disabled:cursor-not-allowed disabled:opacity-40";

const TONE: Record<string, string> = {
  warn: "border-amber-400 bg-amber-50 text-amber-900",
  plum: "border-plum/40 bg-plum/10 text-plum",
  lilac: "border-lilac bg-lilac-soft/40 text-ink",
  green: "border-emerald-300 bg-emerald-50 text-emerald-900",
  mute: "border-line bg-cream-2/40 text-ink-soft",
};

export type MigradosTab = "usuarios" | "resgates";

/** Sub-tabs of "Legado e migração": each one a route (deep-link + SSR). */
export function MigradosTabs({ active }: { active: MigradosTab }) {
  const tabs: Array<{ key: MigradosTab; label: string; href: string }> = [
    { key: "usuarios", label: "Usuários", href: "/admin/migrados" },
    { key: "resgates", label: "Resgates 1.0", href: "/admin/migrados/resgates" },
  ];
  return (
    <nav aria-label="Seções de legado e migração" className="border-b border-line">
      <ul className="-mb-px flex gap-1 overflow-x-auto">
        {tabs.map((tab) => {
          const isActive = tab.key === active;
          return (
            <li key={tab.key} className="shrink-0">
              <a
                href={tab.href}
                aria-current={isActive ? "page" : undefined}
                className={[
                  "inline-flex min-h-11 items-center whitespace-nowrap border-b-2 px-4 font-mono text-[12px] uppercase tracking-[0.12em] transition-colors",
                  "focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-plum",
                  isActive ? "border-plum text-ink" : "border-transparent text-ink-soft hover:border-line hover:text-plum",
                ].join(" ")}
              >
                {tab.label}
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

export function StatusResgate({ status }: { status: StatusResgateLegado }) {
  const s = STATUS_RESGATE_LEGADO[status];
  return (
    <span
      title={s.gloss}
      className={`inline-flex items-center rounded-full border px-2 py-0.5 font-mono text-[10.5px] uppercase tracking-[0.1em] ${TONE[s.tone]}`}
    >
      {s.label}
    </span>
  );
}

function SnapshotLinha({ snapshot }: { snapshot: { snapshotTomadoEm: Date | string; origem: string } }) {
  return (
    <p className="text-[12px] text-ink-soft">
      Snapshot do 1.0 tomado em{" "}
      <strong className="font-semibold text-ink">
        {new Date(snapshot.snapshotTomadoEm).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}
      </strong>{" "}
      · origem {snapshot.origem}
    </p>
  );
}

export interface ResgatesListaProps {
  data: PaginaResgatesLegado | undefined;
  isFetching: boolean;
  error: string | null;
  busca: string;
  onBusca: (v: string) => void;
  status: StatusResgateLegado | "";
  onStatus: (v: StatusResgateLegado | "") => void;
  /** Default view: only profiles with saldo > 0 (aperture-vi6zx). */
  comSaldo: boolean;
  onComSaldo: (v: boolean) => void;
  page: number;
  pageSize: number;
  onPage: (p: number) => void;
  /** Opens the detail modal over the list. */
  onVerDetalhes: (legacyProfileId: number) => void;
}

export function ResgatesLegadoLista(p: ResgatesListaProps) {
  const { data } = p;
  const pages = data ? Math.max(1, Math.ceil(data.totalCount / p.pageSize)) : 1;
  return (
    <section className="space-y-4">
      {data?.snapshot ? (
        <SnapshotLinha snapshot={data.snapshot} />
      ) : (
        data && <p className="text-[13px] text-ink-soft">Nenhum snapshot do 1.0 importado ainda.</p>
      )}
      {data && (
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <Valor rotulo="Saldo original (snapshot)" cents={data.totais.saldoOriginalCents} />
          <Valor rotulo="Já registrado aqui" cents={data.totais.registradoCents} />
          <Valor rotulo="Saldo a conciliar" cents={data.totais.saldoCents} />
        </dl>
      )}
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex min-w-[220px] flex-1 flex-col gap-1 sm:max-w-md">
          <span className={label}>Buscar (nome, nº do perfil, CPF ou e-mail)</span>
          <input
            id="admin-resgates-legado-busca"
            type="search"
            value={p.busca}
            maxLength={120}
            autoComplete="off"
            onChange={(e) => p.onBusca(e.target.value)}
            className={input}
          />
        </label>
        <label className="flex min-w-[180px] flex-col gap-1">
          <span className={label}>Mostrar</span>
          <select
            id="admin-resgates-legado-saldo"
            value={p.comSaldo ? "com_saldo" : "todos"}
            onChange={(e) => p.onComSaldo(e.target.value === "com_saldo")}
            className={input}
          >
            <option value="com_saldo">Com saldo{data ? ` (${data.comSaldoCount})` : ""}</option>
            <option value="todos">Todos{data ? ` (${STATUS_ORDEM.reduce((n, s) => n + data.counts[s], 0)})` : ""}</option>
          </select>
        </label>
        <label className="flex min-w-[200px] flex-col gap-1">
          <span className={label}>Status</span>
          <select
            id="admin-resgates-legado-status"
            value={p.status}
            onChange={(e) => p.onStatus(e.target.value as StatusResgateLegado | "")}
            className={input}
          >
            <option value="">Todos os status</option>
            {STATUS_ORDEM.map((s) => (
              <option key={s} value={s}>
                {STATUS_RESGATE_LEGADO[s].label}
                {data ? ` (${data.counts[s]})` : ""}
              </option>
            ))}
          </select>
        </label>
      </div>
      {p.error && (
        <p role="alert" className="text-[13px] text-red-800">
          Não consegui carregar: {p.error}
        </p>
      )}
      <div className="overflow-x-auto rounded-md border border-line" aria-busy={p.isFetching}>
        <table className="w-full min-w-[640px] text-left text-[13px]">
          <thead className="bg-cream-2/40">
            <tr>
              <th className={`px-3 py-2 ${label}`}>Perfil 1.0</th>
              <th className={`px-3 py-2 ${label}`}>Nome</th>
              <th className={`px-3 py-2 ${label}`}>Status</th>
              <th className={`px-3 py-2 text-right ${label}`}>Saldo original</th>
              <th className={`px-3 py-2 text-right ${label}`}>Registrado</th>
              <th className={`px-3 py-2 text-right ${label}`}>Saldo</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {data?.items.length === 0 && (
              <tr>
                <td colSpan={7} className="px-3 py-6 text-center text-ink-soft">
                  Nenhum resultado.
                </td>
              </tr>
            )}
            {data?.items.map((i) => (
              <tr key={i.legacyProfileId} className="border-t border-line">
                <td className="px-3 py-2 font-mono">#{i.legacyProfileId}</td>
                <td className="px-3 py-2">
                  <div>{i.nome ?? "—"}</div>
                  <div className="text-[12px] text-ink-soft">{i.nomeResponsavel ?? ""}</div>
                  {!i.temContaBancaria && <SemDadosBancarios />}
                </td>
                <td className="px-3 py-2">
                  <StatusResgate status={i.status} />
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{formatBRL(i.saldoOriginalCents)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{formatBRL(i.registradoCents)}</td>
                <td className="px-3 py-2 text-right font-semibold tabular-nums">{formatBRL(i.saldoCents)}</td>
                <td className="px-3 py-2 text-right">
                  <a
                    className="underline hover:text-plum"
                    href={`/admin/migrados/resgates?perfil=${i.legacyProfileId}`}
                    onClick={(e) => {
                      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                      e.preventDefault();
                      p.onVerDetalhes(i.legacyProfileId);
                    }}
                  >
                    Ver detalhes
                  </a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex items-center justify-between gap-3">
        <span className="text-[12px] text-ink-soft">
          {data ? `${data.totalCount} perfis · página ${p.page} de ${pages}` : "Carregando…"}
        </span>
        <div className="flex gap-2">
          <button type="button" className={button} disabled={p.page <= 1} onClick={() => p.onPage(p.page - 1)}>
            Anterior
          </button>
          <button type="button" className={button} disabled={p.page >= pages} onClick={() => p.onPage(p.page + 1)}>
            Próxima
          </button>
        </div>
      </div>
    </section>
  );
}

/**
 * Detail dialog over the list (aperture-vi6zx). Closes on ✕, backdrop or
 * Escape — except while a registration/correction is in flight (`ocupado`),
 * so its result is never lost behind a closed dialog. The page behind is
 * inert, Tab/Shift+Tab cycle inside it, and focus returns to the opener.
 */
export function ResgateLegadoModal({
  titulo,
  onFechar,
  ocupado = false,
  children,
}: {
  titulo: string;
  onFechar: () => void;
  ocupado?: boolean;
  children: ReactNode;
}) {
  const raiz = useRef<HTMLDivElement>(null);
  const fechar = useRef<HTMLButtonElement>(null);
  const painel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Everything outside the dialog becomes inert (no focus, no clicks, hidden
    // from assistive tech); focus moves in and returns to the opener on close.
    const anterior = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const inertes: Element[] = [];
    for (let n: Element | null = raiz.current; n && n !== document.body; n = n.parentElement) {
      for (const irmao of n.parentElement?.children ?? []) {
        if (irmao !== n && !irmao.hasAttribute("inert")) {
          irmao.setAttribute("inert", "");
          inertes.push(irmao);
        }
      }
    }
    fechar.current?.focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = overflow;
      for (const el of inertes) el.removeAttribute("inert");
      anterior?.focus();
    };
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !ocupado) onFechar();
      if (e.key !== "Tab" || !painel.current) return;
      // Keyboard stays inside the dialog: the list underneath is unreachable.
      const focaveis = [
        ...painel.current.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ];
      const primeiro = focaveis[0];
      const ultimo = focaveis[focaveis.length - 1];
      if (!primeiro || !ultimo) {
        // Everything disabled (a write in flight): focus parks on the panel itself.
        e.preventDefault();
        painel.current.focus();
        return;
      }
      const ativo = document.activeElement;
      const dentro = ativo instanceof Node && painel.current.contains(ativo);
      if (e.shiftKey && (!dentro || ativo === primeiro)) {
        e.preventDefault();
        ultimo.focus();
      } else if (!e.shiftKey && (!dentro || ativo === ultimo)) {
        e.preventDefault();
        primeiro.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onFechar, ocupado]);
  return (
    <div
      ref={raiz}
      role="dialog"
      aria-modal="true"
      aria-labelledby="admin-resgates-legado-modal-titulo"
      className="fixed inset-0 z-50 flex items-start justify-center p-2 sm:p-6"
    >
      <button
        type="button"
        aria-label="Fechar detalhes"
        tabIndex={-1}
        disabled={ocupado}
        onClick={onFechar}
        className="absolute inset-0 bg-ink/30 backdrop-blur-[1px]"
      />
      <div
        ref={painel}
        tabIndex={-1}
        className="relative flex max-h-full w-full max-w-4xl flex-col overflow-hidden rounded-lg border border-line bg-paper shadow-lg"
      >
        <div className="flex items-center justify-between gap-3 border-b border-line bg-cream-2/40 px-4 py-2">
          <p id="admin-resgates-legado-modal-titulo" className={label}>
            {titulo}
          </p>
          <button ref={fechar} type="button" className={button} disabled={ocupado} onClick={onFechar}>
            Fechar
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-5">{children}</div>
      </div>
    </div>
  );
}

function SemDadosBancarios() {
  return (
    <span className="mt-1 inline-flex rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 font-mono text-[10px] uppercase tracking-[0.1em] text-amber-900">
      sem dados bancários
    </span>
  );
}

function Valor({ rotulo, cents, forte }: { rotulo: string; cents: number; forte?: boolean }) {
  return (
    <div className="rounded-md border border-line bg-paper p-3">
      <dt className={label}>{rotulo}</dt>
      <dd className={`mt-1 tabular-nums ${forte ? "text-[18px] font-semibold text-ink" : "text-[15px] text-ink"}`}>
        {formatBRL(cents)}
      </dd>
    </div>
  );
}

export function ResgateLegadoDetalhe({ d, acoes }: { d: DetalheResgateLegado; acoes?: React.ReactNode }) {
  const conta = d.contaBancaria;
  return (
    <section className="space-y-6">
      <header className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-[16px] font-semibold text-ink">
            {d.nome ?? "Sem nome"} <span className="font-mono text-ink-soft">· perfil 1.0 #{d.legacyProfileId}</span>
          </h2>
          <StatusResgate status={d.status} />
        </div>
        {d.nomeResponsavel && <p className="text-[13px] text-ink-soft">Responsável: {d.nomeResponsavel}</p>}
        {d.email && <p className="text-[13px] text-ink-soft">E-mail do 1.0: {d.email}</p>}
        <SnapshotLinha snapshot={d.snapshot} />
        {d.motivos.length > 0 && (
          <ul role="alert" className="list-disc space-y-1 rounded-md border border-amber-400 bg-amber-50 p-3 pl-6 text-[13px] text-amber-900">
            {d.motivos.map((m) => (
              <li key={m}>{motivoLabel(m)}</li>
            ))}
          </ul>
        )}
      </header>

      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Valor rotulo="Bruto (pagamentos a pagar)" cents={d.brutoCents} />
        <Valor rotulo="Taxas" cents={d.taxasCents} />
        <Valor rotulo="Líquido solicitado" cents={d.liquidoSolicitadoCents} />
        <Valor rotulo="Líquido sem solicitação" cents={d.liquidoDisponivelCents} />
        <Valor rotulo="Taxa de resgate (sem solicitação)" cents={d.taxaResgateCents} />
        <Valor rotulo="Saldo original" cents={d.saldoOriginalCents} />
        <Valor rotulo="Já registrado aqui" cents={d.registradoCents} />
        <Valor rotulo="Saldo" cents={d.saldoCents} forte />
        {d.aguardandoLiberacaoCents > 0 && (
          <Valor rotulo="Aguardando liberação (no saldo)" cents={d.aguardandoLiberacaoCents} />
        )}
        {d.aguardandoLiberacaoAntigoCents > 0 && (
          <Valor rotulo="Aguardando liberação (antigo, fora do saldo)" cents={d.aguardandoLiberacaoAntigoCents} />
        )}
      </dl>
      {d.transferidoLegadoCents > 0 && (
        <p className="text-[13px] text-ink-soft">
          Já transferido pelo 1.0 (histórico, não entra no saldo): {formatBRL(d.transferidoLegadoCents)}
        </p>
      )}

      <section className="space-y-2">
        <h3 className="text-[14px] font-semibold text-ink">Dados bancários do 1.0</h3>
        {conta ? (
          <dl className="grid grid-cols-1 gap-x-6 gap-y-1 text-[13px] sm:grid-cols-2">
            <div>Titular: {conta.titular ?? "—"}</div>
            <div>CPF: {conta.documento ?? "—"}</div>
            <div>Banco: {conta.banco ?? "—"}</div>
            <div>
              Agência: {conta.agencia ?? "—"}
              {conta.agenciaDv ? `-${conta.agenciaDv}` : ""}
            </div>
            <div>
              Conta: {conta.conta ?? "—"}
              {conta.contaDv ? `-${conta.contaDv}` : ""} ({conta.tipo ?? "—"})
            </div>
          </dl>
        ) : (
          <p className="text-[13px] text-ink-soft">
            <SemDadosBancarios /> A mãe precisa informar PIX/conta pelo contato. O registro continua permitido.
          </p>
        )}
      </section>

      {acoes}

      <section className="space-y-2">
        <h3 className="text-[14px] font-semibold text-ink">Pagamentos (itens)</h3>
        <div className="overflow-x-auto rounded-md border border-line">
          <table className="w-full min-w-[760px] text-left text-[13px]">
            <thead className="bg-cream-2/40">
              <tr>
                <th className={`px-3 py-2 ${label}`}>Origem</th>
                <th className={`px-3 py-2 ${label}`}>Data</th>
                <th className={`px-3 py-2 ${label}`}>Tipo</th>
                <th className={`px-3 py-2 ${label}`}>Presente</th>
                <th className={`px-3 py-2 ${label}`}>Classe</th>
                <th className={`px-3 py-2 text-right ${label}`}>Bruto</th>
                <th className={`px-3 py-2 text-right ${label}`}>Líquido</th>
                <th className={`px-3 py-2 ${label}`}>Pedido</th>
              </tr>
            </thead>
            <tbody>
              {d.pagamentos.map((p) => (
                <tr key={`${p.origem}:${p.legacyId}`} className="border-t border-line align-top">
                  <td className="px-3 py-2 font-mono">
                    {p.origem === "antiga" ? "1.0 antiga" : "1.0 nova"} #{p.legacyId}
                  </td>
                  <td className="px-3 py-2">{p.criadoEm ?? "—"}</td>
                  <td className="px-3 py-2">{p.paymentType}</td>
                  <td className="px-3 py-2">
                    {p.presente ?? "—"}
                    {p.presenteador && <div className="text-[12px] text-ink-soft">de {p.presenteador}</div>}
                  </td>
                  <td className="px-3 py-2">
                    {classePagamentoLabel(p)}
                    {p.motivos.length > 0 && (
                      <div className="text-[12px] text-amber-900">{p.motivos.map(motivoLabel).join("; ")}</div>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{formatBRL(p.brutoCents)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{formatBRL(p.liquidoCents)}</td>
                  <td className="px-3 py-2 font-mono">{p.pedidoIds.map((id) => `#${id}`).join(", ") || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {d.pedidos.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-[14px] font-semibold text-ink">Pedidos de resgate do 1.0</h3>
          <ul className="space-y-1 text-[13px]">
            {d.pedidos.map((p) => (
              <li key={`${p.origem}:${p.legacyId}`}>
                <span className="font-mono">
                  {p.origem === "antiga" ? "1.0 antiga" : "1.0 nova"} #{p.legacyId}
                </span>{" "}
                · {p.criadoEm} · status “{p.status}” · {formatBRL(p.amountCents)} − taxa {formatBRL(p.feeCents)} ={" "}
                <strong>{formatBRL(p.liquidoCents)}</strong>
                {p.motivos.length > 0 && (
                  <span className="text-amber-900"> · {p.motivos.map(motivoLabel).join("; ")}</span>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}

export interface RegistrarProps {
  saldoCents: number;
  hoje: string;
  pending: boolean;
  error: string | null;
  onConfirmar: (dados: { valorCents: number; dataEfetiva: string; referenciaBancaria: string; motivo: string; idempotencyKey: string }) => void;
}

/** Form → review → explicit confirmation. The idempotency key lives for the whole form. */
export function RegistrarTransferencia(p: RegistrarProps) {
  const [aberto, setAberto] = useState(false);
  const [revisando, setRevisando] = useState(false);
  const [chave, setChave] = useState("");
  const [form, setForm] = useState<RegistroForm>({ valor: "", dataEfetiva: p.hoje, referenciaBancaria: "", motivo: "" });
  const problema = problemaRegistro(form, p.saldoCents, p.hoje);
  const set = (k: keyof RegistroForm) => (e: { target: { value: string } }) => {
    setForm({ ...form, [k]: e.target.value });
    setRevisando(false);
  };
  if (!aberto) {
    return (
      <button
        type="button"
        className={primary}
        onClick={() => {
          setChave(novaChave());
          setAberto(true);
        }}
      >
        Registrar transferência realizada
      </button>
    );
  }
  return (
    <form
      className="space-y-3 rounded-md border border-plum/40 bg-paper p-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (problema) return;
        if (!revisando) return setRevisando(true);
        p.onConfirmar({
          valorCents: parseValorCents(form.valor) as number,
          dataEfetiva: form.dataEfetiva,
          referenciaBancaria: form.referenciaBancaria.trim(),
          motivo: form.motivo.trim(),
          idempotencyKey: chave,
        });
      }}
    >
      <h3 className="text-[14px] font-semibold text-ink">Registrar transferência realizada</h3>
      <p role="note" className="rounded-md border border-amber-400 bg-amber-50 p-3 text-[13px] text-amber-900">
        <strong>Este registro não envia dinheiro.</strong> Use só depois de a transferência ter sido feita pelo banco.
        Ele apenas dá baixa no saldo do 1.0 e fica no histórico.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1">
          <span className={label}>Valor transferido (R$) · saldo {formatBRL(p.saldoCents)}</span>
          <input required inputMode="decimal" value={form.valor} onChange={set("valor")} className={input} placeholder="150,00" />
        </label>
        <label className="flex flex-col gap-1">
          <span className={label}>Data efetiva</span>
          <input required type="date" max={p.hoje} value={form.dataEfetiva} onChange={set("dataEfetiva")} className={input} />
        </label>
        <label className="flex flex-col gap-1">
          <span className={label}>Referência bancária (E2E/comprovante)</span>
          <input required maxLength={200} value={form.referenciaBancaria} onChange={set("referenciaBancaria")} className={input} />
        </label>
        <label className="flex flex-col gap-1">
          <span className={label}>Motivo</span>
          <input required maxLength={1000} value={form.motivo} onChange={set("motivo")} className={input} />
        </label>
      </div>
      {problema && form.valor !== "" && <p className="text-[13px] text-red-800">{problema}</p>}
      {revisando && !problema && (
        <p role="alert" className="rounded-md border border-plum/40 bg-plum/10 p-3 text-[13px] text-ink">
          Confirmar o registro de <strong>{formatBRL(parseValorCents(form.valor) as number)}</strong> transferidos em{" "}
          {form.dataEfetiva} (ref. {form.referenciaBancaria.trim()})? Nenhum dinheiro será enviado.
        </p>
      )}
      {p.error && (
        <p role="alert" className="text-[13px] text-red-800">
          {p.error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={primary} disabled={problema !== null || p.pending}>
          {revisando ? "Confirmar" : "Revisar"}
        </button>
        <button type="button" className={button} onClick={() => setAberto(false)}>
          Cancelar
        </button>
      </div>
    </form>
  );
}

type Baixa = DetalheResgateLegado["historico"][number];

export interface HistoricoProps {
  historico: DetalheResgateLegado["historico"];
  hoje: string;
  pending: boolean;
  error: string | null;
  onCorrigir: (dados: {
    baixaId: string;
    motivo: string;
    idempotencyKey: string;
    novo?: { valorCents: number; dataEfetiva: string; referenciaBancaria: string };
  }) => void;
}

export function HistoricoRegistros(p: HistoricoProps) {
  return (
    <section className="space-y-2">
      <h3 className="text-[14px] font-semibold text-ink">Histórico</h3>
      {p.historico.length === 0 && <p className="text-[13px] text-ink-soft">Nenhuma transferência registrada aqui.</p>}
      <ul className="space-y-2">
        {p.historico.map((h) => (
          <li key={h.id} className="rounded-md border border-line p-3 text-[13px]">
            <div className="flex flex-wrap items-center gap-2">
              <strong className="tabular-nums">{formatBRL(h.valorCents)}</strong>
              <span>{h.tipo === "reversao" ? "reversão (correção)" : "transferência registrada"}</span>
              {h.revertida && <span className="text-ink-soft">· corrigida depois</span>}
            </div>
            <div className="text-ink-soft">
              Efetiva em {h.dataEfetiva} · ref. {h.referenciaBancaria} · por {h.ator} em{" "}
              {new Date(h.criadoEm).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}
            </div>
            <div>Motivo: {h.motivo}</div>
            {h.tipo === "transferencia" && !h.revertida && <CorrigirRegistro baixa={h} {...p} />}
          </li>
        ))}
      </ul>
    </section>
  );
}

function CorrigirRegistro({ baixa, hoje, pending, error, onCorrigir }: HistoricoProps & { baixa: Baixa }) {
  const [aberto, setAberto] = useState(false);
  const [chave, setChave] = useState("");
  const [motivo, setMotivo] = useState("");
  const [comNovo, setComNovo] = useState(false);
  const [novo, setNovo] = useState({ valor: "", dataEfetiva: baixa.dataEfetiva, referenciaBancaria: "" });
  if (!aberto) {
    return (
      <button
        type="button"
        className={`${button} mt-2`}
        onClick={() => {
          setChave(novaChave());
          setAberto(true);
        }}
      >
        Corrigir registro
      </button>
    );
  }
  const novoCents = parseValorCents(novo.valor);
  const invalido =
    motivo.trim() === "" ||
    (comNovo && (novoCents === null || novo.referenciaBancaria.trim() === "" || novo.dataEfetiva > hoje));
  return (
    <form
      className="mt-2 space-y-2 rounded-md border border-line bg-cream-2/30 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (invalido) return;
        if (!window.confirm("Estornar este registro com um lançamento reversor? O registro original fica no histórico.")) return;
        onCorrigir({
          baixaId: baixa.id,
          motivo: motivo.trim(),
          idempotencyKey: chave,
          ...(comNovo
            ? {
                novo: {
                  valorCents: novoCents as number,
                  dataEfetiva: novo.dataEfetiva,
                  referenciaBancaria: novo.referenciaBancaria.trim(),
                },
              }
            : {}),
        });
      }}
    >
      <p className="text-[12px] text-ink-soft">
        A correção cria um lançamento reversor de {formatBRL(-baixa.valorCents)}; nada é apagado. Não envia nem estorna dinheiro.
      </p>
      <label className="flex flex-col gap-1">
        <span className={label}>Motivo da correção (obrigatório)</span>
        <input required maxLength={1000} value={motivo} onChange={(e) => setMotivo(e.target.value)} className={input} />
      </label>
      <label className="flex items-center gap-2 text-[13px]">
        <input type="checkbox" checked={comNovo} onChange={(e) => setComNovo(e.target.checked)} /> Registrar o valor correto
      </label>
      {comNovo && (
        <div className="grid gap-2 sm:grid-cols-3">
          <input aria-label="Valor correto (R$)" inputMode="decimal" value={novo.valor} onChange={(e) => setNovo({ ...novo, valor: e.target.value })} className={input} placeholder="150,00" />
          <input aria-label="Data efetiva" type="date" max={hoje} value={novo.dataEfetiva} onChange={(e) => setNovo({ ...novo, dataEfetiva: e.target.value })} className={input} />
          <input aria-label="Referência bancária" maxLength={200} value={novo.referenciaBancaria} onChange={(e) => setNovo({ ...novo, referenciaBancaria: e.target.value })} className={input} />
        </div>
      )}
      {error && (
        <p role="alert" className="text-[13px] text-red-800">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <button type="submit" className={primary} disabled={invalido || pending}>
          Corrigir
        </button>
        <button type="button" className={button} onClick={() => setAberto(false)}>
          Cancelar
        </button>
      </div>
    </form>
  );
}
