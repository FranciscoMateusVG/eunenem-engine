import { useState } from 'react';
import { AdminShell } from './components/eunenem/admin/AdminShell.js';
import { trpc } from './lib/trpc.js';

export function AdminSugestoesPage() {
  return <AdminShell activeNav="sugestoes" breadcrumb={[{ label: 'Admin', href: '/admin' }, { label: 'Críticas e Sugestões' }]}><Sugestoes /></AdminShell>;
}

function Sugestoes() {
  const [pagina, setPagina] = useState(0);
  const utils = trpc.useUtils();
  const lista = trpc.admin.sugestoes.listar.useQuery({ pagina });
  const marcar = trpc.admin.sugestoes.marcarLida.useMutation({ onSuccess: () => utils.admin.sugestoes.listar.invalidate() });
  return <section>
    <h1 className="text-2xl font-semibold">Críticas e Sugestões</h1>
    <p className="mb-6 text-sm">Mensagens da comunidade, das mais recentes para as mais antigas.</p>
    {lista.isLoading && <p role="status">Carregando críticas e sugestões…</p>}
    {lista.error && <p role="alert">Não foi possível carregar as críticas e sugestões. <button onClick={() => lista.refetch()} className="underline min-h-11">Tentar novamente</button></p>}
    {marcar.error && <p role="alert">Não foi possível marcar como lida. Tente novamente.</p>}
    {lista.data?.itens.length === 0 && <p>Nenhuma crítica ou sugestão por aqui ainda.</p>}
    <ul className="space-y-4">{lista.data?.itens.map((item) => <li key={item.id} className="rounded-lg border border-line p-4 break-words">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold">{item.lida_em ? 'Lida' : 'Nova'}</span>
        <time dateTime={new Date(item.criada_em).toISOString()}>{new Date(item.criada_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}</time>
      </div>
      <p className="mt-2 text-sm">{item.nome_exibicao} · {item.email}</p>
      <p className="text-sm">Página: {item.contexto}</p>
      <p className="my-4 whitespace-pre-wrap">{item.texto}</p>
      {!item.lida_em && <button type="button" disabled={marcar.isPending} onClick={() => marcar.mutate({ id: item.id })} className="min-h-11 rounded border border-line px-4 disabled:opacity-50">Marcar como lida</button>}
    </li>)}</ul>
    <nav aria-label="Páginas de críticas e sugestões" className="mt-6 flex items-center gap-4">
      <button className="min-h-11 disabled:opacity-50" disabled={pagina === 0 || lista.isFetching} onClick={() => setPagina(pagina - 1)}>Anterior</button>
      <span>Página {pagina + 1}</span>
      <button className="min-h-11 disabled:opacity-50" disabled={!lista.data?.temMais || lista.isFetching} onClick={() => setPagina(pagina + 1)}>Próxima</button>
    </nav>
  </section>;
}
