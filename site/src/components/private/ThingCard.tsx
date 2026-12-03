// What the AI filed for one thing, with one-tap fixes: change the section, pick another of the shop's photos, cut it
// out again. Used right after a capture (CaptureReceipt), in the inbox, and in the private home's "Needs a look".
import { useEffect, useRef, useState } from 'preact/hooks';
import { api } from './api';
import { toast } from './ui/toast';

export interface Thing {
  id: string; title: string; kind: string | null; visibility: string | null; url: string | null; page: string | null; edit: string;
  category: string | null; subtype: string | null; brand: string | null; price: number | null; currency: string | null;
  artwork: { media: string | null; thumb: string | null; full: string | null; clip: string | null; treatment: string | null } | null;
  picture_pending: boolean;
  cutout: { status: string; provider?: string | null; reason?: string | null; since?: string };
  lists: Array<{ path: string; title: string | null }>;
}

const money = (t: Thing) => (t.price != null ? `${t.currency && t.currency !== 'USD' ? t.currency + ' ' : '$'}${Number.isInteger(t.price) ? t.price : t.price.toFixed(2)}` : null);
const cutLine = (t: Thing): string | null => {
  const c = t.cutout;
  if (t.picture_pending) return 'Getting the picture…';
  if (c.status === 'pending') return c.provider === 'local' ? 'Cutting out the background on your Mac (every 10 minutes while it is awake)…' : 'Cutting out the background…';
  if (c.status === 'failed') return `Cutout failed: ${c.reason ?? 'no clear subject'}. Try another photo.`;
  if (c.status === 'ready' && t.artwork?.treatment === 'cutout') return null;
  if (c.status === 'not-cut') return null;
  if (!t.artwork) return t.url ? 'No picture yet.' : null;
  return t.artwork.treatment === 'paper' ? 'Shown whole (not cut out).' : null;
};

export default function ThingCard({ id, onClose, compact = false }: { id: string; onClose?: () => void; compact?: boolean }) {
  const [t, setT] = useState<Thing | null>(null);
  const [sections, setSections] = useState<string[]>([]);
  const [err, setErr] = useState('');
  const [photos, setPhotos] = useState<Array<{ url: string; thumb: string }> | null>(null);
  const [loadingPhotos, setLoadingPhotos] = useState(false);
  const [busy, setBusy] = useState('');
  const [custom, setCustom] = useState(false);
  const timer = useRef<number | null>(null);

  const load = async () => {
    try {
      const r = await api<{ thing: Thing; sections: string[] }>(`/api/things/${id}`);
      setT(r.thing); setSections(r.sections); setErr('');
      // keep watching while the picture or its cutout is on the way
      const waiting = r.thing.picture_pending || r.thing.cutout.status === 'pending';
      if (timer.current) clearTimeout(timer.current);
      if (waiting) timer.current = window.setTimeout(load, 5000);
    } catch (e) { setErr((e as Error).message); }
  };
  useEffect(() => { load(); return () => { if (timer.current) clearTimeout(timer.current); }; }, [id]);

  const setFacts = async (body: Record<string, unknown>, label: string) => {
    setBusy(label);
    try {
      const r = await api<{ thing: Thing | null }>(`/api/things/${id}/facts`, { method: 'POST', body: JSON.stringify(body) });
      if (r.thing) setT(r.thing);
      toast('Saved · live after the next build');
    } catch (e) { toast(`Not saved: ${(e as Error).message}`); }
    finally { setBusy(''); }
  };
  const showPhotos = async () => {
    if (photos) { setPhotos(null); return; }
    setLoadingPhotos(true);
    try { setPhotos((await api<{ photos: Array<{ url: string; thumb: string }> }>(`/api/things/${id}/photos`)).photos); }
    catch (e) { toast(`Could not load the shop's photos: ${(e as Error).message}`); }
    finally { setLoadingPhotos(false); }
  };
  const usePhoto = async (url: string) => {
    setBusy('photo');
    try {
      await api(`/api/things/${id}/photo`, { method: 'POST', body: JSON.stringify({ url }) });
      setPhotos(null);
      toast('Using that photo · cutting it out');
      setT((x) => (x ? { ...x, picture_pending: true } : x));
      if (timer.current) clearTimeout(timer.current);
      timer.current = window.setTimeout(load, 3000);
    } catch (e) { toast(`Not changed: ${(e as Error).message}`); }
    finally { setBusy(''); }
  };
  const recut = async () => {
    setBusy('recut');
    try {
      await api(`/api/things/${id}/recut`, { method: 'POST' });
      setT((x) => (x ? { ...x, cutout: { status: 'pending', provider: x.cutout.provider } } : x));
      if (timer.current) clearTimeout(timer.current);
      timer.current = window.setTimeout(load, 4000);
    } catch (e) { toast(`Not queued: ${(e as Error).message}`); }
    finally { setBusy(''); }
  };

  if (err) return <div class="thing thing--err"><p class="mono">Could not load it: {err}</p>{onClose && <button class="btn btn--small" onClick={onClose}>Close</button>}</div>;
  if (!t) return <div class="thing"><p class="mono muted">Loading…</p></div>;
  const pic = t.artwork?.treatment === 'cutout' && t.artwork.clip ? t.artwork.clip : t.artwork?.thumb ?? t.artwork?.full;
  const line = cutLine(t);
  const isThing = !['book', 'album', 'film', 'tv'].includes(t.kind ?? '');
  const showSection = sections.length > 0;
  const section = t.category ?? '';
  return (
    <div class={`thing ${compact ? 'thing--compact' : ''}`}>
      <div class={`thing__pic ${t.artwork?.treatment === 'cutout' && t.artwork.clip ? 'thing__pic--cut' : ''}`}>
        {pic ? <img src={pic} alt="" /> : <span class="mono muted">{t.picture_pending ? '…' : 'No picture'}</span>}
      </div>
      <div class="thing__body">
        <p class="thing__title">{t.title}</p>
        <p class="mono muted thing__meta">{[t.kind === 'product' ? null : t.kind, t.brand, money(t), t.lists.map((l) => l.title ?? l.path.split('/').pop()).join(', ')].filter(Boolean).join(' · ')}</p>
        {showSection && (
          <label class="thing__field mono">
            <span>Section</span>
            {custom
              ? <input autoFocus placeholder="New section" onKeyDown={(e) => { if (e.key === 'Enter') { const v = (e.target as HTMLInputElement).value.trim(); setCustom(false); if (v) setFacts({ category: v }, 'section'); } if (e.key === 'Escape') setCustom(false); }} onBlur={(e) => { const v = (e.target as HTMLInputElement).value.trim(); setCustom(false); if (v && v !== section) setFacts({ category: v }, 'section'); }} />
              : (
                <select value={section} disabled={busy === 'section'} onChange={(e) => { const v = (e.target as HTMLSelectElement).value; if (v === '__new') { setCustom(true); return; } setFacts({ category: v || null }, 'section'); }}>
                  {!section && <option value="">Other (no section)</option>}
                  {[...new Set([...(section ? [section] : []), ...sections])].map((s) => <option value={s}>{s}</option>)}
                  <option value="__new">New section…</option>
                </select>
              )}
          </label>
        )}
        {line && <p class={`mono thing__status ${t.cutout.status === 'failed' ? 'thing__status--warn' : ''}`}>{line}</p>}
        <div class="chips thing__tools">
          {isThing && t.url && <button type="button" class="btn btn--small" disabled={loadingPhotos || busy === 'photo'} onClick={showPhotos}>{photos ? 'Hide photos' : loadingPhotos ? 'Loading photos…' : 'Other photos'}</button>}
          {isThing && t.artwork?.media && t.cutout.status !== 'pending' && !t.picture_pending && <button type="button" class="btn btn--small" disabled={busy === 'recut'} onClick={recut}>{t.cutout.status === 'ready' ? 'Cut out again' : 'Cut out'}</button>}
          <a class="btn btn--soft btn--small" href={t.edit}>Edit</a>
          {t.page && <a class="btn btn--soft btn--small" href={t.page}>View</a>}
          {onClose && <button type="button" class="btn btn--soft btn--small" onClick={onClose}>Done</button>}
        </div>
        {photos && (
          photos.length
            ? <ul class="thing__photos">{photos.map((p) => <li key={p.url}><button type="button" title="Use this photo" disabled={busy === 'photo'} onClick={() => usePhoto(p.url)}><img src={p.thumb} alt="" loading="lazy" referrerpolicy="no-referrer" /></button></li>)}</ul>
            : <p class="mono muted">The shop page has no other photos I can read. Paste one in the editor.</p>
        )}
      </div>
    </div>
  );
}
