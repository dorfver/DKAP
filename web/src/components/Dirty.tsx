// Unsaved changes (Mitesh 23-Nov): leaving a page with a form half filled asks the user to finish and save it, or cancel it.
// Typing or picking inside the page marks it changed (filters and search boxes do not); a successful save, Cancel or the
// page change clears it.
let dirty = false;
export const isDirty = () => dirty;
export const setDirty = (v: boolean) => { dirty = v; };
const counts = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  // v47h (3.75 point 4): search panels, table tool bars (date range, advanced filter, saved views, columns), column filters,
  // pager and tabs never count - only data entry does
  return !!el?.closest && !!el.closest('#main') && !el.closest('.filters, [data-nodirty], .head, .crumb, .searchpanel, .dt-bar, .dt-panel, .dt-f, .dt-pager, .toolbar, .fbar, [role=tablist]');
};
let installed = false;
export function installDirtyTracking() {
  if (installed) return; installed = true;
  document.addEventListener('input', e => { if (counts(e.target)) dirty = true; }, true);
  document.addEventListener('dkap:edit', e => { if (counts(e.target)) dirty = true; }, true);
  // Cancel / Back buttons discard on purpose
  document.addEventListener('click', e => {
    const b = (e.target as HTMLElement)?.closest?.('button');
    if (b && /^(cancel|← back)$/i.test((b.textContent ?? '').trim())) dirty = false;
  }, true);
  window.addEventListener('beforeunload', e => { if (dirty) { e.preventDefault(); e.returnValue = ''; } });
}

export function LeaveDialog({ onStay, onLeave }: { onStay: () => void; onLeave: () => void }) {
  return <div className="overlay" role="dialog" aria-modal="true" aria-labelledby="leave-t">
    <div className="dialog">
      <h3 id="leave-t">Unsaved changes</h3>
      <p>You have started a transaction on this page that is not saved. Finish it and save it, or cancel it before you leave.</p>
      <div className="row"><button className="btn" autoFocus onClick={onStay}>Stay and save</button>
        <button className="btn ghost danger" onClick={onLeave}>Cancel the transaction and leave</button></div>
    </div></div>;
}
