import { useCallback, useEffect, useRef, useState } from "react";
import { AdminShell } from "@/components/eunenem/admin/AdminShell";
import type { StatusResgateLegado } from "@/components/eunenem/admin/resgates-legado/contract";
import {
  HistoricoRegistros,
  MigradosTabs,
  RegistrarTransferencia,
  ResgateLegadoDetalhe,
  ResgateLegadoModal,
  ResgatesLegadoLista,
} from "@/components/eunenem/admin/resgates-legado/ResgatesLegado";
import { trpc } from "@/lib/trpc";

// /admin/migrados/resgates[?perfil=:id] — "Legado e migração → Resgates 1.0" (aperture-gjx7j).
//
// Saldos do EuNeném 1.0 importados de um snapshot do MySQL legado. A única
// escrita é REGISTRAR uma transferência já feita por fora (nunca envia
// dinheiro) e corrigi-la por lançamento reversor. Status, saldos e bloqueios
// vêm do servidor.
//
// aperture-vi6zx: a lista abre só "com saldo" por padrão; o detalhe abre em
// modal sobre a lista (deep-link `?perfil=`); o antigo /resgates/:id abre o
// mesmo modal.

const PAGE_SIZE = 50;
const DEBOUNCE_MS = 300;
const BASE = "/admin/migrados/resgates";

function hojeSaoPaulo(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
}

/** `?perfil=` of a URL search string, when it is a valid legacy profile id. */
export function perfilDaBusca(search: string): number | null {
  const v = new URLSearchParams(search).get("perfil");
  return v && /^[1-9]\d{0,9}$/.test(v) ? Number(v) : null;
}

export function AdminResgatesLegadoPage({ legacyProfileId }: { legacyProfileId?: number }) {
  return (
    <AdminShell
      activeBc="usuario"
      activeNav="migrados"
      breadcrumb={[
        { label: "admin", href: "/admin" },
        { label: "legado e migração", href: "/admin/migrados" },
        { label: "resgates 1.0" },
      ]}
      bcContext={<>snapshot EuNeném 1.0 · registro manual</>}
    >
      <section className="space-y-6">
        <header className="space-y-2">
          <h1 className="text-[18px] font-semibold tracking-tight text-ink">Legado e migração</h1>
          <MigradosTabs active="resgates" />
        </header>
        <Lista perfilInicial={legacyProfileId ?? null} />
      </section>
    </AdminShell>
  );
}

function Lista({ perfilInicial }: { perfilInicial: number | null }) {
  const [busca, setBusca] = useState("");
  const [buscaDebounced, setBuscaDebounced] = useState("");
  const [status, setStatus] = useState<StatusResgateLegado | "">("");
  const [comSaldo, setComSaldo] = useState(true);
  const [page, setPage] = useState(1);
  const [perfil, setPerfil] = useState<number | null>(perfilInicial);
  // A registration/correction in flight pins the modal: history navigation is undone.
  const ocupado = useRef(false);
  const perfilAtual = useRef(perfil);
  perfilAtual.current = perfil;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setBuscaDebounced(busca.trim()), DEBOUNCE_MS);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [busca]);

  // The modal lives in the URL: `?perfil=` opens it, back/forward follow it,
  // and the old /resgates/:id link is rewritten to the list + modal.
  useEffect(() => {
    if (perfilInicial !== null) window.history.replaceState(null, "", `${BASE}?perfil=${perfilInicial}`);
    else setPerfil(perfilDaBusca(window.location.search));
    const onPop = () => {
      if (ocupado.current && perfilAtual.current !== null) {
        window.history.pushState(null, "", `${BASE}?perfil=${perfilAtual.current}`);
        return;
      }
      setPerfil(perfilDaBusca(window.location.search));
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [perfilInicial]);
  const abrir = useCallback((id: number) => {
    window.history.pushState(null, "", `${BASE}?perfil=${id}`);
    setPerfil(id);
  }, []);
  const marcarOcupado = useCallback((v: boolean) => {
    ocupado.current = v;
  }, []);
  const fechar = useCallback(() => {
    window.history.pushState(null, "", BASE);
    setPerfil(null);
  }, []);

  const query = trpc.admin.usuarios.legado.resgates.listar.useQuery(
    {
      busca: buscaDebounced || undefined,
      status: status || undefined,
      comSaldo,
      page,
      pageSize: PAGE_SIZE,
    },
    { placeholderData: (prev) => prev },
  );
  return (
    <>
      <p className="max-w-2xl text-[13px] leading-relaxed text-ink-soft">
        Saldos do EuNeném 1.0 por perfil, conciliados a partir do snapshot importado. “Disponível, sem solicitação” e
        “Solicitado, a pagar” são coisas diferentes; casos ambíguos ficam <strong>em revisão</strong> e não aceitam
        registro.
      </p>
      <ResgatesLegadoLista
        data={query.data}
        isFetching={query.isFetching}
        error={query.error?.message ?? null}
        busca={busca}
        onBusca={(v) => {
          setBusca(v);
          setPage(1);
        }}
        status={status}
        onStatus={(v) => {
          setStatus(v);
          setPage(1);
        }}
        comSaldo={comSaldo}
        onComSaldo={(v) => {
          setComSaldo(v);
          setPage(1);
        }}
        page={page}
        pageSize={PAGE_SIZE}
        onPage={setPage}
        onVerDetalhes={abrir}
      />
      {perfil !== null && (
        <Detalhe
          key={perfil}
          legacyProfileId={perfil}
          onFechar={fechar}
          onOcupado={marcarOcupado}
        />
      )}
    </>
  );
}

function Detalhe({
  legacyProfileId,
  onFechar,
  onOcupado,
}: {
  legacyProfileId: number;
  onFechar: () => void;
  onOcupado: (ocupado: boolean) => void;
}) {
  const utils = trpc.useUtils();
  const query = trpc.admin.usuarios.legado.resgates.detalhe.useQuery({ legacyProfileId });
  const [formKey, setFormKey] = useState(0);
  const refresh = async () => {
    await utils.admin.usuarios.legado.resgates.invalidate();
    setFormKey((k) => k + 1);
  };
  const registrar = trpc.admin.usuarios.legado.resgates.registrar.useMutation({ onSuccess: refresh });
  const corrigir = trpc.admin.usuarios.legado.resgates.corrigir.useMutation({ onSuccess: refresh });
  const hoje = hojeSaoPaulo();
  const d = query.data;
  const ocupado = registrar.isPending || corrigir.isPending;
  useEffect(() => {
    onOcupado(ocupado);
    if (!ocupado) return () => onOcupado(false);
    // Leaving the page (reload, back past the app) asks first while a write is in flight.
    const segurar = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", segurar);
    return () => {
      window.removeEventListener("beforeunload", segurar);
      onOcupado(false);
    };
  }, [ocupado, onOcupado]);

  return (
    <ResgateLegadoModal
      titulo={`Perfil 1.0 #${legacyProfileId}`}
      onFechar={onFechar}
      ocupado={ocupado}
    >
      {query.isLoading ? (
        <p className="text-[13px] text-ink-soft">Carregando…</p>
      ) : query.error || !d ? (
        <p role="alert" className="text-[13px] text-red-800">
          {query.error?.message ?? "Perfil não encontrado."}
        </p>
      ) : (
        <ResgateLegadoDetalhe
          d={d}
          acoes={
            <section className="space-y-3">
              {d.podeRegistrar ? (
                <RegistrarTransferencia
                  key={formKey}
                  saldoCents={d.saldoCents}
                  hoje={hoje}
                  pending={registrar.isPending}
                  error={registrar.error?.message ?? null}
                  onConfirmar={(dados) => registrar.mutate({ ...dados, legacyProfileId, versaoEsperada: d.versao })}
                />
              ) : (
                <p className="text-[13px] text-ink-soft">
                  {d.status === "em_revisao"
                    ? "Registro bloqueado: o saldo está em revisão."
                    : "Não há saldo a registrar."}
                </p>
              )}
              <HistoricoRegistros
                key={`h${formKey}`}
                historico={d.historico}
                hoje={hoje}
                pending={corrigir.isPending}
                error={corrigir.error?.message ?? null}
                onCorrigir={(dados) => corrigir.mutate({ ...dados, versaoEsperada: d.versao })}
              />
            </section>
          }
        />
      )}
    </ResgateLegadoModal>
  );
}
