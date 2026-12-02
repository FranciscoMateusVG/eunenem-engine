import { useEffect, useRef, useState } from "react";
import { AdminShell } from "@/components/eunenem/admin/AdminShell";
import type { StatusResgateLegado } from "@/components/eunenem/admin/resgates-legado/contract";
import {
  HistoricoRegistros,
  MigradosTabs,
  RegistrarTransferencia,
  ResgateLegadoDetalhe,
  ResgatesLegadoLista,
} from "@/components/eunenem/admin/resgates-legado/ResgatesLegado";
import { trpc } from "@/lib/trpc";

// /admin/migrados/resgates[/:id] — "Legado e migração → Resgates 1.0" (aperture-gjx7j).
//
// Saldos do EuNeném 1.0 importados de um snapshot do MySQL legado. A única
// escrita é REGISTRAR uma transferência já feita por fora (nunca envia
// dinheiro) e corrigi-la por lançamento reversor. Status, saldos e bloqueios
// vêm do servidor.

const PAGE_SIZE = 50;
const DEBOUNCE_MS = 300;

function hojeSaoPaulo(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
}

export function AdminResgatesLegadoPage({ legacyProfileId }: { legacyProfileId?: number }) {
  return (
    <AdminShell
      activeBc="usuario"
      activeNav="migrados"
      breadcrumb={[
        { label: "admin", href: "/admin" },
        { label: "legado e migração", href: "/admin/migrados" },
        ...(legacyProfileId
          ? [{ label: "resgates 1.0", href: "/admin/migrados/resgates" }, { label: `perfil #${legacyProfileId}` }]
          : [{ label: "resgates 1.0" }]),
      ]}
      bcContext={<>snapshot EuNeném 1.0 · registro manual</>}
    >
      <section className="space-y-6">
        <header className="space-y-2">
          <h1 className="text-[18px] font-semibold tracking-tight text-ink">Legado e migração</h1>
          <MigradosTabs active="resgates" />
        </header>
        {legacyProfileId ? <Detalhe legacyProfileId={legacyProfileId} /> : <Lista />}
      </section>
    </AdminShell>
  );
}

function Lista() {
  const [busca, setBusca] = useState("");
  const [buscaDebounced, setBuscaDebounced] = useState("");
  const [status, setStatus] = useState<StatusResgateLegado | "">("");
  const [page, setPage] = useState(1);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setBuscaDebounced(busca.trim()), DEBOUNCE_MS);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [busca]);
  const query = trpc.admin.usuarios.legado.resgates.listar.useQuery(
    {
      busca: buscaDebounced || undefined,
      status: status || undefined,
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
        page={page}
        pageSize={PAGE_SIZE}
        onPage={setPage}
      />
    </>
  );
}

function Detalhe({ legacyProfileId }: { legacyProfileId: number }) {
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

  if (query.isLoading) return <p className="text-[13px] text-ink-soft">Carregando…</p>;
  if (query.error || !query.data) {
    return (
      <p role="alert" className="text-[13px] text-red-800">
        {query.error?.message ?? "Perfil não encontrado."}
      </p>
    );
  }
  const d = query.data;
  return (
    <>
      <a href="/admin/migrados/resgates" className="text-[13px] underline hover:text-plum">
        ← voltar para a lista
      </a>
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
    </>
  );
}
