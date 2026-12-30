// Saved forms (Mitesh 24-Nov, Document2 points 20 and 25): "Save" keeps a part-filled form for the user; the saved forms are
// listed on the same page with Open / Delete. Attached files are not kept in a saved form: attach them before sending.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { ConfirmAction } from './Ui';

export type Draft<T> = { id: number; title: string; data: T; updated_at: string; fileName?: string | null; hasFile?: boolean; removeOn?: string | null };

/** Keeps the id of the saved form being worked on, saves, lists and deletes. Call done() after the form is sent. */
export function useDrafts<T extends object>(form: string) {
  const [list, setList] = useState<Draft<T>[]>([]); const [id, setId] = useState<number | null>(null); const [note, setNote] = useState('');
  const load = useCallback(() => api<Draft<T>[]>(`/api/drafts?form=${encodeURIComponent(form)}`).then(setList).catch(() => setList([])), [form]);
  useEffect(() => { load(); }, [load]);
  // v46g point 8: extra = the file of a saved invoice (its readingId, or the file itself), kept with it
  const save = async (title: string, data: T, extra?: { readingId?: number; file?: { fileName: string; mime: string; base64: string } }) => {
    setNote('');
    try { const r = await api<{ id: number }>('/api/drafts', { id: id ?? undefined, form, title: title.trim() || 'Untitled', data, ...(extra ?? {}) }, 'PUT'); setId(r.id); await load();
      setNote(`Saved ${new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}. It is listed under "Saved, not sent" on this page.`); }
    catch (e) { setNote((e as Error).message); }
  };
  const remove = async (d: number) => { await api(`/api/drafts/${d}`, undefined, 'DELETE').catch(() => {}); if (d === id) setId(null); load(); };
  const done = async () => { if (id) await remove(id); setId(null); setNote(''); };
  return { list, id, setId, save, remove, done, note, reload: load };
}

/** "Saved, not sent" list: Open puts the saved values back into the form. */
export function DraftList<T>({ d, onOpen, what = 'form', openRow }: { d: { list: Draft<T>[]; id: number | null; setId: (n: number | null) => void; remove: (n: number) => void }; onOpen: (data: T) => void; what?: string;
  openRow?: (x: Draft<T>) => void }) {
  if (!d.list.length) return null;
  return <div className="card"><h3>Saved, not sent ({d.list.length})</h3>
    <p className="hint">Your saved {what}s. Open one to finish and send it.{what === 'invoice' ? ' The invoice file is kept with it; a saved invoice not sent is removed 60 days after it was last saved (reminder by e-mail at 30 days).' : ' Attached files are not kept in a saved ' + what + '.'}</p>
    <div className="wrap"><table className="tbl compact"><tbody>{d.list.map(x => <tr key={x.id} className={x.id === d.id ? 'sel' : ''}>
      <td>{x.title}{x.hasFile && <div className="small hint">File kept{x.fileName ? `: ${x.fileName}` : ''}</div>}{x.removeOn && <div className="small hint">Removed on {new Date(x.removeOn).toLocaleDateString('en-GB')} if not sent</div>}</td><td className="small nw">saved {new Date(x.updated_at).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}</td>
      <td className="nw" style={{ textAlign: 'right' }}><button className="btn sm" onClick={() => { if (openRow) { openRow(x); return; } d.setId(x.id); onOpen(x.data); window.scrollTo(0, 0); }}>{x.id === d.id ? 'Open again' : 'Open'}</button>{' '}
        <ConfirmAction className="btn sm ghost" label="Delete" question={`Delete the saved ${what} "${x.title}"?`} yesLabel="Delete" onConfirm={() => d.remove(x.id)} /></td></tr>)}</tbody></table></div></div>;
}
