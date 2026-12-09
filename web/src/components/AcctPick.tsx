// GL account picked segment by segment from the ledger's lists (Mitesh 23-Nov: no free-text accounts).
import { Lov } from './Lov';

const SEGS = [
  { set: 'gl_company', label: 'Company' }, { set: 'gl_account', label: 'Account' }, { set: 'gl_product', label: 'Product' },
  { set: 'gl_client', label: 'Client' }, { set: 'gl_cost_centre', label: 'Cost centre' }, { set: 'gl_location', label: 'Location' },
  { set: 'gl_intercompany', label: 'Inter co.' }, { set: 'gl_future1', label: 'Future 1' }, { set: 'gl_future2', label: 'Future 2' }];
const INDIA = (x: { code: string }) => ['11', '12', '13', '14', '21'].includes(x.code);   // Dorf Ketal India companies
const DEF = ['', '', '9951', '1201', '000', '', '00', '0000', '000'];

/** value = 'cc.aaaaaa.pppp.cccc.ccc.lll.ii.ffff.fff'; onChange gets the full account once all 9 are picked, else ''. */
export function AcctPick({ value, onChange, disabled, company }: { value: string; onChange: (v: string) => void; disabled?: boolean; company?: string | null }) {
  const parts = value && value.split('.').length === 9 ? value.split('.') : DEF.map((d, i) => i === 0 && company ? company : d);
  if (company) parts[0] = company;   // the company always comes from the GSTIN / location picked and cannot be changed (Mitesh 25-Nov)
  const set = (i: number, code: string | null) => {
    const p = [...parts]; p[i] = code ?? '';
    onChange(p.every(Boolean) ? p.join('.') : p.join('.'));
  };
  return <div className="acctpick">
    {SEGS.map((s, i) => <div key={s.set} className="aseg"><label className="small">{s.label}</label>
      <Lov set={s.set} value={parts[i] || null} disabled={disabled || (i === 0 && !!company)} showCode onPick={c => set(i, c)}
        filter={i === 0 ? INDIA : undefined} /></div>)}
    <div className="small mono" style={{ gridColumn: '1 / -1' }}>{parts.every(Boolean) ? parts.join('.') : 'Pick every segment'}</div>
  </div>;
}
