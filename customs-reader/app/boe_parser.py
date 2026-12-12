"""Read an ICEGATE Bill of Entry PDF (text layer) and return the fields needed for the
EY Purchase Register (IMPG / SEZG rows). Pure Python: needs only pypdf.
Validated on 714 DKCIL BOEs (Apr-Oct 2026): every BOE agrees with its Part I summary page."""
import re, subprocess, sys, json, csv, os

def load_sez_master(path=os.path.join(os.path.dirname(os.path.abspath(__file__)), 'sez_units.csv')):
    """(IEC, SEZ port code) -> GSTIN of the SEZ unit. Rows without an IEC are never matched."""
    try:
        with open(path, newline='', encoding='utf-8-sig') as f:
            return {(r['sez_iec'].strip(), r['sez_port_code'].strip().upper()): r['sez_gstin'].strip()
                    for r in csv.DictReader(f) if r['sez_iec'].strip()}
    except FileNotFoundError:
        return {}

SEZ_MASTER = load_sez_master()

def load_our_pans(path=os.path.join(os.path.dirname(os.path.abspath(__file__)), 'our_pans.csv')):
    try:
        with open(path, newline='', encoding='utf-8-sig') as f:
            return {r['pan'].strip().upper() for r in csv.DictReader(f) if r['pan'].strip()}
    except FileNotFoundError:
        return set()

OUR_PANS = load_our_pans()

def classify(d):
    """-> (EY supply type or None, reason). None = not part of our EY upload."""
    typ, kind = (d.get('be_type') or '').upper(), (d.get('be_kind') or '').upper()
    gst = d.get('importer_gstin') or ''
    if gst[2:12] not in OUR_PANS:
        return None, 'Importer is not in config\\our_pans.csv (other group company, or a customer buying from our SEZ unit)'
    if typ == 'W' or 'WAREHOUSE' in kind:
        return None, 'Into-bond warehouse BE: IGST deferred, ITC on the ex-bond BE'
    if typ == 'Z' or 'SEZ IMPORT' in kind:
        return None, 'Import into SEZ unit: duty foregone, no IGST paid'
    if typ == 'M' or 'DTA CLEARANCE' in kind:
        return 'SEZG', 'Purchase from SEZ unit'
    if typ in ('H', 'X') or 'HOME CONSUMPTION' in kind or 'EX-BOND' in kind:
        return 'IMPG', 'Import' + (' (ex-bond)' if typ == 'X' or 'EX-BOND' in kind else '')
    return None, f'Unknown BE type {typ} / {kind}: check'

NUM = r'-?\d[\d,]*\.?\d*'

import logging
logging.getLogger('pypdf').setLevel(logging.ERROR)

def pdf_text(path):
    """Text of the PDF with its page layout kept. Uses pypdf (pure Python, ships with the tool);
    falls back to poppler's pdftotext when pypdf is not installed."""
    try:
        import pypdf
    except ImportError:
        return subprocess.run(['pdftotext', '-layout', path, '-'], capture_output=True, text=True, check=True).stdout
    r = pypdf.PdfReader(path)
    return '\n'.join(pg.extract_text(extraction_mode='layout') for pg in r.pages)

def to_num(s):
    try:
        return float(s.replace(',', ''))
    except (ValueError, AttributeError):
        return None

def cols_from_header(header):
    """'1. BCD 2.CVD_05 3.SWS ...' -> [(label, centre position)]"""
    out = []
    for m in re.finditer(r'(\d+)\.\s?([A-Z][A-Z_.0-9 ]*?)(?=\s+\d+\.|\s*$)', header):
        lab = m.group(2).strip().replace(' ', '')
        out.append((lab, (m.start() + m.end()) / 2))
    return out

def assign(line, cols, start=12):
    """numbers on a value line -> {label: value} by nearest column centre"""
    res = {}
    for m in re.finditer(NUM, line):
        if m.start() < start:         # skip the row caption ('Rate', 'Amount')
            continue
        centre = (m.start() + m.end()) / 2
        lab = min(cols, key=lambda c: abs(c[1] - centre))[0]
        res[lab] = to_num(m.group())
    return res

def parse(path):
    t = pdf_text(path)
    lines = t.splitlines()
    d = {'file': os.path.basename(path)}
    # ---- header (repeated on every page; take the first) ----
    for i, l in enumerate(lines):
        if 'Port Code' in l and 'BE No' in l:
            m = re.search(r'([A-Z0-9]{6})\s+(\d{6,8})\s+(\d{2}/\d{2}/\d{4})\s+(\w+)', lines[i + 1])
            if m:
                d['port_code'], d['be_no'], d['be_date'], d['be_type'] = m.groups()
                break
    m = re.search(r'GSTIN/TYPE\s+([0-9A-Z]{15})/(\w)', t); d['importer_gstin'] = m.group(1) if m else None
    m = re.search(r'IEC/Br\s+(\S+)', t);                    d['iec'] = m.group(1) if m else None
    m = re.search(r'BILL\s+OF\s+ENTRY\s+FOR\s+([A-Z][A-Z \-]*?)\s+(?:PKG|\n)', t)
    d['be_kind'] = re.sub(r'\s+', ' ', m.group(1)).strip() if m else None
    m = re.search(r'OOC DATE\s+(\d{2}-\d{2}-\d{4})', t);    d['ooc_date'] = m.group(1) if m else None
    for i, l in enumerate(lines):
        if re.search(r'1\.IMPORTER\s+NAME\s+&\s+ADDRESS', l):
            nxt = [x.strip() for x in lines[i + 1:i + 8] if x.strip() and x.strip() not in ('DECLARANT', 'B.')]
            d['importer_name'] = re.split(r'\s{3,}', nxt[0])[0] if nxt else None
            break
    for i, l in enumerate(lines):
        if re.search(r'3\.SUPPLIER\s+NAME\s+&\s+ADDRESS', l):
            nxt = [x for x in lines[i + 1:i + 4] if x.strip()]
            d['supplier_name'] = re.split(r'\s{3,}', nxt[0].strip())[0] if nxt else None
            break
    m = re.search(r'1 USD=([\d.]+)INR', t); d['usd_rate'] = to_num(m.group(1)) if m else None
    # ---- SEZ to DTA clearance: mode SEZ / 'SEZ UNIT DTLS' block ----
    m = re.search(r'SEZ UNIT DTLS:\s*(.+)', t)
    sez = [m.group(1).strip()] if m else []
    if m:                                   # continuation lines of the right-hand column
        i0 = t[:m.start()].count('\n')
        for x in lines[i0 + 1:i0 + 6]:
            if re.search(r'2\.CB|3\.AEO|4\.UCR', x):        # end of the SEZ unit block
                break
            r = re.split(r'\s{3,}', x.strip())
            if len(r) > 1 and r[-1] not in ('OP', 'B.') and not r[-1].startswith(('2.CB', '3.AEO')):
                sez.append(r[-1])
    d['sez_unit'] = ' '.join(sez) or None
    m = re.search(r'SEZ UNIT DTLS:\s*IEC\s*(\d+)', t); d['sez_iec'] = m.group(1) if m else None
    d['sez_gstin'] = SEZ_MASTER.get((d['sez_iec'] or '', (d.get('port_code') or '').upper()))
    d['is_sez'] = bool(sez) or 'DTA CLEARANCE' in (d.get('be_kind') or '')
    # ---- Part I duty summary (for the cross-check of the items) ----
    d['summary'] = {}
    for i, l in enumerate(lines):
        if re.search(r'1\.\s*BCD\s+2\.\s*ACD.*7\.\s*IGST', l):
            cols = cols_from_header(l)
            for x in lines[i + 1:i + 8]:
                if re.search(r'\d', x) and not re.search(r'[A-Z]{3,}', x):
                    d['summary'] = assign(x, cols)
                    break
            break
    m = re.search(r'Nos\s+(\d+)\s+(\d+)\s+(\d+)', t)
    d['n_inv'], d['n_items'] = (int(m.group(1)), int(m.group(2))) if m else (None, None)
    # ---- items (Part III, one block per item) ----
    items = []
    for i, l in enumerate(lines):
        # '1  1  29071990  NOEXCISE  DESC ...' (pypdf may print '1  29071990  NOEXCISE1DESC ...')
        m = re.match(r'\s*(\d+)\s+(?:(\d+)\s+)?(\d{8})\s+(?:NOEXCISE\s*(\d+)?)?\s*(.*?)(?:\s{2,}[NY](?:\s+[NY]){4})?\s*$', l)
        if not m:
            continue
        if not any(re.search(r'5\.ITEM\s+DESCRIPTION', x) for x in lines[max(0, i - 8):i]):
            continue
        it = {'inv_sno': int(m.group(1)), 'item_sno': int(m.group(2) or m.group(4) or 0), 'cth': m.group(3),
              'desc': re.sub(r'\s+', ' ', m.group(5)).strip()}
        # assessable value / total duty
        for j in range(i, min(i + 30, len(lines))):
            if re.search(r'29\.ASSESS\s+VALUE', lines[j]):
                for k in range(j + 1, min(j + 6, len(lines))):      # skip watermark-only lines
                    nums = re.findall(NUM, lines[k])
                    if len(nums) >= 2:
                        it['assess_value'], it['total_duty'] = to_num(nums[-2]), to_num(nums[-1])
                        break
                break
        # duty table: header '1. BCD 2.CVD_05 3.SWS 4.SAD 5.IGST 6.G. CESS ...'
        for j in range(i, min(i + 40, len(lines))):
            if re.search(r'1\.\s*BCD.*5\.\s*IGST', lines[j]):
                cols = cols_from_header(lines[j])
                for k in range(j + 1, min(j + 25, len(lines))):
                    mc = re.search(r'(Rate|Amount)\b', lines[k][:40])
                    if not mc:
                        continue
                    if mc.group(1) == 'Rate' and 'rate' not in it:
                        it['rate'] = assign(lines[k], cols, mc.end())
                    elif mc.group(1) == 'Amount':
                        it['amount'] = assign(lines[k], cols, mc.end())
                        break
                break
        items.append(it)
    d['items'] = items
    # cross-checks: items found vs BOE header, IGST / assessable value of items vs Part I summary (rounded)
    chk = []
    if d['n_items'] is not None and d['n_items'] != len(items):
        chk.append(f"items read {len(items)} <> BOE {d['n_items']}")
    sm = d['summary']
    igst_items = sum((it.get('amount') or {}).get('IGST', 0) or 0 for it in items)
    av_items = sum(it.get('assess_value') or 0 for it in items)
    if sm.get('IGST') is not None and abs(igst_items - sm['IGST']) > 1:
        chk.append(f"IGST items {igst_items:.2f} <> summary {sm['IGST']}")
    if sm.get('TOT.ASSVAL') is not None and abs(av_items - sm['TOT.ASSVAL']) > 1:
        chk.append(f"AV items {av_items:.2f} <> summary {sm['TOT.ASSVAL']}")
    d['check'] = '; '.join(chk) or 'OK'
    d['ey_supply_type'], d['class_reason'] = classify(d)
    return d

def ey_rows(d):
    """EY IMPG rows (one per BOE item): GST taxable value = assessable value + customs duties (excl. IGST/cess)"""
    rows = []
    for seq, it in enumerate(d['items'], 1):
        a, r = it.get('amount', {}), it.get('rate', {})
        igst = a.get('IGST', 0) or 0
        cess = a.get('G.CESS', 0) or 0
        duties = sum(v or 0 for k, v in a.items() if k not in ('IGST', 'G.CESS', 'T.VALUE'))
        av_plus_duty = round((it.get('assess_value') or 0) + duties, 2)
        rate = r.get('IGST') or 0
        # GST taxable value = value IGST was charged on. Normally AV + BCD + SWS; when BCD is paid by
        # scrip / foregone (amount 0 but rate > 0) the IGST base still includes it -> take IGST / rate.
        taxable = round(igst * 100 / rate, 2) if rate else av_plus_duty
        if abs(taxable - av_plus_duty) <= 1:
            taxable = av_plus_duty
        rows.append({
            'ReturnPeriod': None, 'RecipientGSTIN': d['importer_gstin'], 'DocumentType': 'INV',
            'SupplyType': d.get('ey_supply_type'),
            'SupplierGSTIN': d.get('sez_gstin') if d.get('ey_supply_type') == 'SEZG' else None,   # from sez_units.csv
            'SEZUnit': d.get('sez_unit'),
            'DocumentNumber': d['be_no'], 'DocumentDate': d['be_date'].replace('/', '-'), 'LineNumber': seq,
            'SupplierName': d.get('supplier_name'), 'POS': d['importer_gstin'][:2] if d['importer_gstin'] else None,
            'PortCode': d['port_code'], 'BillOfEntry': d['be_no'], 'BillOfEntryDate': d['be_date'].replace('/', '-'),
            'CIFValue': it.get('assess_value'), 'CustomDuty': round(duties, 2), 'HSNorSAC': it['cth'],
            'ItemDescription': it['desc'][:100], 'TaxableValue': taxable,
            'IntegratedTaxRate': r.get('IGST'), 'IntegratedTaxAmount': igst,
            'CessAmountAdvalorem': cess, 'InvoiceValue': round(taxable + igst + cess, 2),
            'CHK_AV_plus_duty': av_plus_duty,
            'CHK_SEZ': ('SEZ unit not in sez_units.csv (IEC ' + str(d.get('sez_iec')) + ' / port ' + str(d.get('port_code')) + ')')
                       if d.get('ey_supply_type') == 'SEZG' and not d.get('sez_gstin') else None,
            'CHK_Note': 'Taxable = IGST / rate (duty paid by scrip / foregone)' if taxable != av_plus_duty else None,
        })
    return rows

if __name__ == '__main__':
    d = parse(sys.argv[1])
    print(json.dumps(d, indent=1))
    print(json.dumps(ey_rows(d), indent=1))
