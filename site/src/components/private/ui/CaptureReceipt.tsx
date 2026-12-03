// After a capture is sent, a small card follows it: "working it out" → what it filed (ThingCard, with fixes), or the
// question it needs answered, or why it failed. Survives moving to another page in the same tab (sessionStorage).
import { useEffect, useRef, useState } from 'preact/hooks';
import { api, type Capture } from '../api';
import ThingCard from '../ThingCard';

const KEY = 'lem:receipt';
interface Q { id: string; question: string; options_json: string }

/** Start following a capture (called by the composer and the inbox form). */
export function showReceipt(captureId: string): void {
  if (typeof window === 'undefined') return;
  try { sessionStorage.setItem(KEY, JSON.stringify({ id: captureId, at: Date.now() })); } catch { /* private mode */ }
  window.dispatchEvent(new CustomEvent('lem:receipt', { detail: { id: captureId } }));
}

function saved(): string | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as { id: string; at: number } | null;
    return v && Date.now() - v.at < 30 * 60 * 1000 ? v.id : null;
  } catch { return null; }
}
const forget = () => { try { sessionStorage.removeItem(KEY); } catch { /* ignore */ } };

export default function CaptureReceipt() {
  const [id, setId] = useState<string | null>(null);
  const [cap, setCap] = useState<Capture | null>(null);
  const [q, setQ] = useState<Q | null>(null);
  const [answer, setAnswer] = useState('');
  const timer = useRef<number | null>(null);
  const tries = useRef(0);

  useEffect(() => {
    const s = saved();
    if (s) setId(s);
    const on = (e: Event) => { tries.current = 0; setCap(null); setQ(null); setId((e as CustomEvent<{ id: string }>).detail.id); };
    window.addEventListener('lem:receipt', on);
    return () => window.removeEventListener('lem:receipt', on);
  }, []);

  useEffect(() => {
    if (!id) return;
    let alive = true;
    const poll = async () => {
      try {
        const r = await api<{ capture: Capture; question: Q | null }>(`/api/captures/${id}`);
        if (!alive) return;
        setCap(r.capture); setQ(r.question);
        const settled = ['done', 'needs_owner', 'failed', 'cancelled'].includes(r.capture.status);
        if (!settled && tries.current++ < 120) timer.current = window.setTimeout(poll, tries.current < 10 ? 2000 : 5000);
      } catch { if (alive && tries.current++ < 120) timer.current = window.setTimeout(poll, 5000); }
    };
    poll();
    return () => { alive = false; if (timer.current) clearTimeout(timer.current); };
  }, [id]);

  const close = () => { forget(); setId(null); setCap(null); setQ(null); };
  const restart = () => { tries.current = 0; const cur = id; setId(null); setTimeout(() => setId(cur), 0); };
  const reply = async (a: string) => {
    if (!q) return;
    await api(`/api/questions/${q.id}/answer`, { method: 'POST', body: JSON.stringify({ answer: a }) });
    setQ(null); setAnswer(''); restart();
  };
  const retry = async () => { await api(`/api/captures/${id}/retry`, { method: 'POST' }); restart(); };

  if (!id) return null;
  const what = cap ? cap.title || cap.url || cap.why || 'your capture' : 'your capture';
  const item = cap?.status === 'done' ? cap.result?.item : undefined;
  return (
    <aside class="receipt" aria-live="polite">
      {item ? <ThingCard id={item.id} compact onClose={close} /> : (
        <div class="receipt__body">
          <p class="mono muted receipt__what">{what}</p>
          {(!cap || cap.status === 'queued' || cap.status === 'processing') && <p class="receipt__line"><span class="receipt__dot" aria-hidden="true" /> Working out what it is and where it goes…</p>}
          {cap?.status === 'needs_owner' && (
            <form class="ask" onSubmit={(e) => { e.preventDefault(); if (answer.trim()) reply(answer.trim()); }}>
              <p class="ask__q">{q?.question ?? 'It needs an answer from you.'}</p>
              {q && (JSON.parse(q.options_json || '[]') as string[]).map((o) => <button type="button" class="btn btn--small" onClick={() => reply(o)}>{o.replace(/\s*\[[a-z]+:[^\]]+\]/, '')}</button>)}
              {q && <input placeholder="Or type an answer" value={answer} onInput={(e) => setAnswer((e.target as HTMLInputElement).value)} />}
            </form>
          )}
          {cap?.status === 'failed' && <p class="receipt__line thing__status--warn mono">It failed: {cap.error ?? 'unknown error'}</p>}
          {cap?.status === 'done' && !item && (
            <p class="receipt__line">Filed{cap.result?.records?.length ? `: ${cap.result.records.map((r) => r.path.split('/').slice(0, 1).join('')).join(', ')}` : ''} · live in a couple of minutes</p>
          )}
          {cap?.status === 'cancelled' && <p class="receipt__line">Cancelled.</p>}
          <div class="chips">
            {cap?.status === 'failed' && <button type="button" class="btn btn--small" onClick={retry}>Try again</button>}
            <a class="btn btn--soft btn--small" href="/private/?tab=inbox">Inbox</a>
            <button type="button" class="btn btn--soft btn--small" onClick={close}>{cap && ['done', 'cancelled'].includes(cap.status) ? 'Done' : 'Hide'}</button>
          </div>
        </div>
      )}
    </aside>
  );
}
