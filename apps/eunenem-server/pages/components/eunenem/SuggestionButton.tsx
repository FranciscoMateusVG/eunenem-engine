import { useId, useRef, useState } from 'react';
import { trpc } from '../../lib/trpc.js';
import { useAuthModal } from './auth/AuthModalProvider.js';

/** Shared entry point; captures only the page pathname, never URL parameters. */
export function SuggestionButton({ className = '' }: { className?: string }) {
  const { open, dialog } = useSuggestionDialog();
  return <>
    <button type="button" className={`min-h-11 underline underline-offset-4 ${className}`} onClick={open}>Críticas e sugestões</button>
    {dialog}
  </>;
}

/**
 * The suggestion modal without a fixed trigger, so other surfaces (e.g. the
 * painel "Sua página & Conta" row) can open the same dialog from their own
 * control. Render `dialog` once next to the trigger and call `open()`.
 */
export function useSuggestionDialog() {
  const titleId = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const [opened, setOpened] = useState(false);
  const open = () => {
    setOpened(true);
    ref.current?.showModal();
  };
  const dialog = (
    <dialog ref={ref} onClose={() => setOpened(false)} aria-labelledby={titleId} className="suggestion-dialog m-auto w-[calc(100%_-_2rem)] max-w-lg rounded-2xl bg-white p-6 text-plum shadow-xl backdrop:bg-black/40">
      <div className="flex items-start justify-between gap-4">
        <h2 id={titleId} className="text-2xl">Críticas e Sugestões</h2>
        <button type="button" aria-label="Fechar críticas e sugestões" className="min-h-11 min-w-11" onClick={() => ref.current?.close()}>✕</button>
      </div>
      {opened && <SuggestionForm onClose={() => ref.current?.close()} />}
    </dialog>
  );
  return { open, dialog };
}

/** Names the recipient: parents used to take this box for a message to guests. */
function SuggestionRecipient() {
  return <p className="mt-2">Conte para a equipe da EuNeném o que podemos melhorar na plataforma. Seus convidados não veem esta mensagem.</p>;
}

// Footer remains renderable without auth/query providers. Closed dialogs do not
// inject hidden form copy into the page's text or issue account requests.
function SuggestionForm({ onClose }: { onClose: () => void }) {
  const textId = useId();
  const [texto, setTexto] = useState('');
  const me = trpc.auth.me.useQuery();
  const auth = useAuthModal();
  const enviar = trpc.sugestoes.enviar.useMutation({ onSuccess: () => setTexto('') });
  return enviar.isSuccess ? <p role="status" className="py-6">Obrigada! Sua mensagem foi enviada para a equipe da EuNeném.</p> : me.isLoading ? <p role="status">Carregando…</p> : me.error ? <p role="alert">Não foi possível verificar sua conta. Tente novamente.</p> : !me.data ? <>
        <SuggestionRecipient />
        <p className="my-4">Entre na sua conta para enviar sua mensagem.</p>
        <button type="button" className="min-h-11 underline" onClick={() => { onClose(); auth.open('signin'); }}>Entrar na minha conta</button>
      </> : <form onSubmit={(event) => {
        event.preventDefault();
        enviar.mutate({ texto, contexto: window.location.pathname.slice(0, 500) });
      }}>
        <SuggestionRecipient />
        <p className="my-4 text-sm">Não inclua senhas ou dados bancários.</p>
        <label htmlFor={textId} className="block font-medium">Sua mensagem para a EuNeném</label>
        <textarea id={textId} required minLength={5} maxLength={2000} rows={5} value={texto} onChange={(event) => setTexto(event.target.value)} className="mt-2 w-full rounded-lg border border-current p-3 text-base" />
        <p className="text-right text-sm">{texto.length}/2.000</p>
        {enviar.error && <p role="alert" className="my-3 text-red-700">{enviar.error.message}</p>}
        <button type="submit" disabled={enviar.isPending || texto.trim().length < 5} className="mt-3 min-h-11 rounded-full bg-plum px-6 py-2 text-white disabled:opacity-50">{enviar.isPending ? 'Enviando…' : 'Enviar para a EuNeném'}</button>
      </form>;
}
