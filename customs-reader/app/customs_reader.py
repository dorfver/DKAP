"""DK Customs Master - reader for ICEGATE Bill of Entry (BOE) and Shipping Bill (SB) PDFs.

BOE: the EY ITC tool's reader (boe_parser.py, unchanged, validated on 714 BOEs) gives header, duty
summary and items; this module adds containers, BL / AWB (MAWB / HAWB), IGM, invoices, licence debits.
SB : new reader - header, Part I summary, invoices, items, drawback, RoDTEP, AA/DFIA licences, containers.
Needs only Python + pypdf (pdftotext is used when pypdf is missing)."""
import re, os, hashlib
import boe_parser as bp

WATERMARKS = ('OUT OF CHARGE COPY', 'LET EXPORT COPY', 'FIRST COPY OF BILL OF ENTRY')
DATE_S = r'\d{2}-[A-Z]{3}-\d{2}'
MON = {m: i for i, m in enumerate('JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'.split(), 1)}
CONT_RE = re.compile(r'(?<![A-Z0-9])([A-Z]{3}[UJZ]\d{7})(?![0-9])')


def num(s):
    return bp.to_num(s) if s not in (None, '') else None


def iso_date(s):
    """'27-NOV-26' / '27/11/2026' / '27-11-2026' -> '2026-11-27' (text, Excel-safe)"""
    if not s:
        return None
    s = s.strip()
    m = re.match(r'(\d{2})-([A-Z]{3})-(\d{2,4})$', s)
    if m:
        y = int(m.group(3)); y = y + 2000 if y < 100 else y
        return f'{y:04d}-{MON[m.group(2)]:02d}-{int(m.group(1)):02d}'
    m = re.match(r'(\d{2})[/-](\d{2})[/-](\d{4})$', s)
    if m:
        return f'{m.group(3)}-{m.group(2)}-{m.group(1)}'
    return s


def iso6346_ok(c):
    """ISO 6346 check digit of a container number (e.g. MSKU7092581)."""
    vals, v = {}, 10
    for ch in 'ABCDEFGHIJKLMNOPQRSTUVWXYZ':
        if v % 11 == 0:
            v += 1
        vals[ch] = v; v += 1
    tot = sum((vals[ch] if ch.isalpha() else int(ch)) * 2 ** i for i, ch in enumerate(c[:10]))
    return (tot % 11) % 10 == int(c[10])


def file_sha1(path):
    h = hashlib.sha1()
    with open(path, 'rb') as f:
        for b in iter(lambda: f.read(1 << 16), b''):
            h.update(b)
    return h.hexdigest()


def clean(t):
    """Blank the diagonal watermark text (same length, so columns keep their positions)."""
    for w in WATERMARKS:
        t = t.replace(w, ' ' * len(w))
    return t


def col_pos(header, labels):
    """positions of column captions in a header line -> [(key, start)]"""
    out = []
    for key, lab in labels:
        i = header.find(lab)
        if i >= 0:
            out.append((key, i))
    return sorted(out, key=lambda x: x[1])


def by_columns(line, cols, slack=3):
    """tokens of a value line -> {key: 'text'} using the column caption starts as boundaries"""
    res = {}
    for m in re.finditer(r'\S+', line):
        st = m.start()
        key = None
        for k, p in cols:
            if st >= p - slack:
                key = k
        if key:
            res[key] = (res[key] + m.group()) if key in res else m.group()   # glue split tokens
    return res


def section(lines, start_re, stop_re, skip_re=None):
    """lines between a section caption and the next caption, across page breaks (page headers skipped)"""
    out, on = [], False
    for l in lines:
        if re.search(start_re, l):
            on = True
            continue
        if on and re.search(stop_re, l):
            on = False
            continue
        if on and not (skip_re and re.search(skip_re, l)):
            out.append(l)
    return out


PAGE_HDR = (r'Port Code|INDIAN\s+CUSTOMS|CENTRAL BOARD|DEPARTMENT OF|GOVERNMENT OF|IEC/Br|GSTIN/TYPE|CB CODE|'
            r'^\s*TYPE\s+INV|^\s*Nos\s|PKG\s+\d|PART\s+-\s+[IV]+|Page\s+\d+\s+Of|GLOSSARY|Glossary|ICETRAK|ICEGATE')


# =================================================================== BILL OF ENTRY
def parse_boe(path, text=None):
    t = text if text is not None else bp.pdf_text(path)
    real = bp.pdf_text
    bp.pdf_text = lambda p: t           # reuse the text: one read per PDF
    try:
        d = bp.parse(path)
    finally:
        bp.pdf_text = real
    # pypdf glues the item serial to a description that starts with a digit ('NOEXCISE1' + '2,6 DTBP' -> item 12,
    # description ',6 DTBP'). Items run 1, 2, 3 ... per invoice: split the serial back where it is too long.
    nxt = {}
    for it in d.get('items') or []:
        exp = nxt.get(it['inv_sno'], 1)
        s_no = str(it['item_sno'])
        if s_no != str(exp) and s_no.startswith(str(exp)) and len(s_no) > len(str(exp)):
            it['desc'] = s_no[len(str(exp)):] + it['desc']
            it['item_sno'] = exp
            it['sno_fixed'] = True
        nxt[it['inv_sno']] = it['item_sno'] + 1
    tc = clean(t)
    L = tc.splitlines()
    d['doc_type'] = 'BOE'
    d['copy'] = 'OOC' if re.search(r'IEC/Br.*OOC COPY', t) else ('FIRST' if re.search(r'IEC/Br.*FIRST COPY', t) else 'OTHER')
    m = re.search(r'IEC/Br\s+([A-Z0-9]+)/?(\d*)', t)
    if m:
        d['iec'], d['iec_branch'] = m.group(1), m.group(2) or None
    m = re.search(r'CB CODE\s+(\S+)', t); d['cb_code'] = m.group(1) if m else None
    m = re.search(r'2\.CB NAME\s+(.+?)(?:\s{3,}|$)', tc, re.M); d['cb_name'] = m.group(1).strip() if m else None
    d['mode'] = None
    for i, l in enumerate(L):
        if '1.BE STATUS' in l and '2.MODE' in l:
            for x in L[i + 1:i + 5]:
                mm = re.search(r'\b(SEA|AIR|LAND|SEZ|RAIL|POST|COURIER|ICD|CFS)\b', x, re.I)
                if mm:
                    d['mode'] = mm.group(1).upper(); break
            break
    m = re.search(r'PKG\s+(\d+)\s.*?([\d.]+)\s*G\.WT', t)
    d['packages'], d['gross_wt_kg'] = (int(m.group(1)), num(m.group(2))) if m else (None, None)
    m = re.search(r'Nos\s+(\d+)\s+(\d+)\s+(\d+)', t); d['n_cont'] = int(m.group(3)) if m else None
    m = re.search(r'OOC NO\.\s+(\d+)', t); d['ooc_no'] = m.group(1) if m else None
    m = re.search(r'15\.PORT OF LOADING\s+(.+?)(?:\s{3,}|16\.)', tc); d['port_of_loading'] = m.group(1).strip() if m else None
    m = re.search(r'13\.COUNTRY OF ORIGIN\s+(.+?)(?:\s{3,}|14\.)', tc); d['country_of_origin'] = m.group(1).strip() if m else None
    # ---- IGM / BL (sea: MAWB = master BL, HAWB = house BL; air: airway bills). Values wrap onto the next line.
    for k in ('igm_no', 'igm_date', 'inw_date', 'gigm_no', 'gigm_date', 'mawb_no', 'mawb_date', 'hawb_no', 'hawb_date'):
        d[k] = None
    for i, l in enumerate(L):
        if '1.IGM NO' in l and '6.MAWB NO' in l:
            x = L[i + 1] if i + 1 < len(L) else ''
            DM = r'\d{2}/\d{2}/\d{4}'
            mm = re.match(r'\s*(\d+)\s+(?:(' + DM + r')\s+)?(?:(' + DM + r')\s+)?(?:(\d+)\s+)?(?:(' + DATE_S + r')\s+)?'
                          r'(\S+)\s+(' + DM + r')\s+(?:(\S+)\s+(' + DM + r')\s+)?([\d.]+)\s+([\d.]+)\s*$', x)
            if mm:
                g = mm.groups()
                d.update({'igm_no': None if g[0] == '0' else g[0], 'igm_date': iso_date(g[1]), 'inw_date': iso_date(g[2]),
                          'gigm_no': None if g[3] in (None, '0') else g[3], 'gigm_date': iso_date(g[4]),
                          'mawb_no': g[5], 'mawb_date': iso_date(g[6]), 'hawb_no': g[7], 'hawb_date': iso_date(g[8])})
                pm, ph = mm.start(6), (mm.start(8) if g[7] else None)
                for y in L[i + 2:i + 4]:                  # wrapped parts: nearest of the two BL columns
                    if not y.strip() or re.search(r'[a-z]|\d\.[A-Z]', y):
                        break
                    for t2 in re.finditer(r'\S+', y):
                        if ph is not None and abs(t2.start() - ph) < abs(t2.start() - pm):
                            d['hawb_no'] += t2.group()
                        else:
                            d['mawb_no'] += t2.group()
            elif x.strip():
                d['igm_row_unread'] = x.strip()
            break
    # ---- containers: page 1 table + Part IV N (full list)
    conts = {}
    for i, l in enumerate(L):
        if '5.CONTAINER NUMBER' in l and '4.SEAL' in l:
            for x in L[i + 1:i + 30]:
                mm = re.match(r'\s*(\d+)\s+([FL])\s+(.*)$', x)
                if not mm:
                    if x.strip() and not re.search(r'FCL|OOC', x):
                        break
                    continue
                toks = re.split(r'\s{2,}', mm.group(3).strip())
                cn = next((c for c in toks if CONT_RE.fullmatch(c)), None)
                if cn:
                    idx = toks.index(cn)
                    conts[cn] = {'sno': int(mm.group(1)), 'container_no': cn, 'fcl_lcl': mm.group(2),
                                 'seal_no': toks[idx - 1] if idx >= 1 else None,
                                 'truck_no': toks[idx - 2] if idx >= 2 else None}
            break
    nsec = section(L, r'N\. CONTAINER DETAILS', r'^\s*[O-Z]\.\s+[A-Z]|GLOSSARY|^\s*[A-M]\.\s+[A-Z]{3}', PAGE_HDR)
    hdr = next((x for x in L if '1.CONTAINER NUMBER' in x and '3.SEAL NUMBER' in x), None)
    if hdr:
        cols = col_pos(hdr, [('container_no', '1.CONTAINER NUMBER'), ('truck_no', '2.TRUCK NUMBER'),
                             ('seal_no', '3.SEAL NUMBER'), ('fcl_lcl', '4.FCL/LCL')])
        for x in nsec:
            mm = CONT_RE.search(x)
            if not mm or '1.CONTAINER' in x:
                continue
            v = by_columns(x[:mm.start()] + ' ' * (mm.end() - mm.start()) + x[mm.end():], cols)
            cn = mm.group(1)
            rec = conts.get(cn, {'sno': None, 'container_no': cn})
            rec.update({'seal_no': v.get('seal_no') or rec.get('seal_no'), 'truck_no': v.get('truck_no') or rec.get('truck_no'),
                        'fcl_lcl': v.get('fcl_lcl') or rec.get('fcl_lcl')})
            conts[cn] = rec
    d['containers'] = list(conts.values())
    for n, c in enumerate(d['containers'], 1):
        c['sno'] = c.get('sno') or n
        c['iso_check'] = 'OK' if iso6346_ok(c['container_no']) else 'CHECK DIGIT WRONG'
    # ---- invoices: Part IV O (full list) else page 1; dates / terms / PO from Part II
    invs = {}
    osec = section(L, r'O\. INVOICE DETAILS', r'^\s*[P-Z]\.\s+[A-Z]|GLOSSARY', PAGE_HDR)
    for x in osec:
        mm = re.match(r'\s*(\d+)\s+(\S.*?\S)\s{2,}([\d.,]+)\s+([A-Z]{3})\s*$', x)
        if mm:
            invs[int(mm.group(1))] = {'inv_sno': int(mm.group(1)), 'invoice_no': mm.group(2).strip(),
                                       'invoice_value': num(mm.group(3)), 'currency': mm.group(4)}
    if not invs:
        for i, l in enumerate(L):
            if '2.INVOICE NO' in l and '3.INV. AMT' in l:
                for x in L[i + 1:i + 6]:
                    mm = re.search(r'\s(\d{1,3})\s+(\S+)\s+([\d.,]+)\s+([A-Z]{3})\s*$', x)
                    if mm:
                        invs[int(mm.group(1))] = {'inv_sno': int(mm.group(1)), 'invoice_no': mm.group(2),
                                                   'invoice_value': num(mm.group(3)), 'currency': mm.group(4)}
                break
    for i, l in enumerate(L):
        if 'PART - II - INVOICE' not in l:
            continue
        blk = []
        for x in L[i + 1:]:
            if re.search(r'Page\s+\d+\s+Of', x):
                break
            blk.append(x)
        sno, rec = None, {}
        for j, x in enumerate(blk):
            mm = re.match(r'\s*INVOICE\s*(\d+)\s+(\S+)(.*)$', x)
            if mm and sno is None:
                sno = int(mm.group(1))
                rec['invoice_no_p2'] = mm.group(2)
                h = next((y for y in blk[:j] if '3.PURCHASE ORDER' in y), '')
                p = h.find('3.PURCHASE ORDER'); q = h.find('4.LC NO')
                if p > 0:
                    po = x[p:q if q > p else None].strip()
                    rec['po_no'] = po or None
                for y in blk[j + 1:j + 3]:
                    dm = re.search(DATE_S, y)
                    if dm:
                        rec['invoice_date'] = iso_date(dm.group()); break
            mm = re.search(r'14\.Cur\s+([A-Z]{3})', x)
            if mm: rec.setdefault('currency', mm.group(1))
            mm = re.search(r'15\.Term\s+([A-Z]{3})', x)
            if mm: rec['inco_term'] = mm.group(1)
            if '1.INV VALUE' in x:
                for y in blk[j + 1:j + 3]:
                    nm = re.findall(bp.NUM, y)
                    if nm:
                        rec['invoice_value_p2'] = num(nm[0]); break
            if re.search(r'3\.SUPPLIER NAME', x):
                for y in blk[j + 1:j + 3]:
                    if y.strip():
                        rec['supplier_name'] = re.split(r'\s{3,}', y.strip())[0]; break
        if sno is not None:
            base = invs.setdefault(sno, {'inv_sno': sno, 'invoice_no': rec.get('invoice_no_p2')})
            for k, v in rec.items():
                if k == 'invoice_value_p2':
                    base.setdefault('invoice_value', v)
                elif k != 'invoice_no_p2':
                    base.setdefault(k, v)
    d['invoices'] = [invs[k] for k in sorted(invs)]
    # ---- licence debits (Part IV F): one BOE can debit several licences / scrips
    fsec = section(L, r'F\. LICENCE DETAILS', r'G\. SCHEME NOTIFICATION|GLOSSARY', PAGE_HDR)
    lics, unread = [], []
    for x in fsec:
        if not re.search(r'\d{5,}', x) or 'LIC NO' in x:
            continue
        mm = re.match(r'\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(' + DATE_S + r')\s+([A-Z0-9]{1,6})\s+(?:([A-Z]{2}[A-Z0-9]{4})\s+)?'
                      r'([\d.,]+)\s+([\d.,]+)\s+([A-Z]{2,4})\s+([\d.,]+)\s*$', x)
        if mm:
            g = mm.groups()
            lics.append({'inv_sno': int(g[0]), 'item_sno': int(g[1]), 'lic_slno': int(g[2]), 'licence_no': g[3],
                         'licence_date': iso_date(g[4]), 'licence_code': g[5], 'licence_port': g[6],
                         'debit_value': num(g[7]), 'debit_qty': num(g[8]), 'uqc': g[9], 'debit_duty': num(g[10])})
        else:
            unread.append(x.strip())
    d['licences'] = lics
    d['licence_debit_duty'] = round(sum(x['debit_duty'] or 0 for x in lics), 2)
    # ---- extra checks
    chk = [] if d['check'] == 'OK' else [d['check']]
    if d.get('n_cont') is not None and d['n_cont'] != len(d['containers']):
        chk.append(f"containers read {len(d['containers'])} <> BOE {d['n_cont']}")
    if any(c['iso_check'] != 'OK' for c in d['containers']):
        chk.append('container check digit wrong')
    if d.get('n_inv') is not None and d['n_inv'] != len(d['invoices']):
        chk.append(f"invoices read {len(d['invoices'])} <> BOE {d['n_inv']}")
    if d.get('igm_row_unread'):
        chk.append('IGM / BL row not read: ' + d['igm_row_unread'][:80])
    if unread:
        chk.append(f'{len(unread)} licence row(s) not read: ' + ' / '.join(unread)[:200])
    d['check'] = '; '.join(chk) or 'OK'
    return d


# =================================================================== SHIPPING BILL
def parse_sb(path, text=None):
    t = text if text is not None else bp.pdf_text(path)
    tc = clean(t)
    L = tc.splitlines()
    d = {'file': os.path.basename(path), 'doc_type': 'SB'}
    d['copy'] = 'LEO' if 'LET EXPORT COPY' in t else 'FIRST'
    for i, l in enumerate(L):
        if 'Port Code' in l and 'SB No' in l:
            m = re.search(r'([A-Z0-9]{6})\s+(\d{6,8})\s+(' + DATE_S + ')', L[i + 1])
            if m:
                d['port_code'], d['sb_no'], d['sb_date'] = m.group(1), m.group(2), iso_date(m.group(3))
                break
    m = re.search(r'IEC/Br\s+(\S+)\s+(\d+)', t); d['iec'], d['iec_branch'] = (m.group(1), m.group(2)) if m else (None, None)
    m = re.search(r'GSTIN/TYPE\s+([0-9A-Z]{15})\s+(\w+)', t); d['exporter_gstin'], d['gstin_type'] = (m.group(1), m.group(2)) if m else (None, None)
    m = re.search(r'CB CODE\s+(\S+)', t); d['cb_code'] = m.group(1) if m else None
    m = re.search(r'5\.CB NAME\s+(.+?)(?:\s{3,}|$)', tc, re.M); d['cb_name'] = m.group(1).strip() if m else None
    m = re.search(r'Nos\s+(\d+)\s+(\d+)\s+(\d+)', t)
    d['n_inv'], d['n_items'], d['n_cont'] = (int(m.group(1)), int(m.group(2)), int(m.group(3))) if m else (None, None, None)
    m = re.search(r'PKG\s+(\d+)\s+G\.WT\s+KGS\s+([\d.]+)', t)
    d['packages'], d['gross_wt_kg'] = (int(m.group(1)), num(m.group(2))) if m else (None, None)
    # Part I flags: MODE ASSESS EXMN JOBBING MEIS DBK RODTP LICENCE DFRC RE-EXP LUT
    for i, l in enumerate(L):
        if '1.MODE' in l and '11.LUT' in l:
            cols = col_pos(l, [('mode', '1.MODE'), ('assess', '2.ASSESS'), ('exam', '3.EXMN'), ('jobbing', '4.JOBBING'),
                               ('meis', '5.MEIS'), ('dbk', '6.DBK'), ('rodtep', '7.RODTP'), ('licence', '8.LICENCE'),
                               ('dfrc', '9.DFRC'), ('re_export', '10.RE-EXP'), ('lut', '11.LUT')])
            for x in L[i + 1:i + 8]:
                if re.search(r'\b(SEA|AIR|LAND|RAIL|POST|COURIER)\b', x):
                    toks = [(mm.start(), mm.group()) for mm in re.finditer(r'\S+', x)]
                    # values sit right of their captions and drift: scale value positions onto the caption line
                    # (first value = MODE, last value = LUT), then take the nearest caption
                    p0, p1 = toks[0][0], toks[-1][0]
                    h0, h1 = cols[0][1], cols[-1][1]
                    for st, tok in toks:
                        xs = h0 + (st - p0) * (h1 - h0) / (p1 - p0) if p1 > p0 else st
                        k = min(cols, key=lambda c: abs(c[1] - xs))[0]
                        d['flag_' + k] = tok
                    break
            break
    d['mode'] = d.pop('flag_mode', None)
    for key, pat in [('port_of_loading', r'12\.PORT OF LOADING\s+(.+?)(?:\s{3,}|13\.)'),
                     ('country_of_destination', r'13\.COUNTRY OF FINAL\s*DESTINATION\s*(.+?)(?:\s{3,}|$)'),
                     ('state_of_origin', r'14\.STATE OF ORIGIN\s+(.+?)(?:\s{3,}|15\.)'),
                     ('port_of_final_destination', r'15\.PORT OF FINAL DESTINATION\s*(.+?)(?:\s{3,}|$)'),
                     ('port_of_discharge', r'16\.PORT OF DISCHARGE\s*(.+?)(?:\s{3,}|17\.)'),
                     ('country_of_discharge', r'17\.COUNTRY OF DISCHARGE\s+(.+?)(?:\s{3,}|$)')]:
        m = re.search(pat, tc, re.M); d[key] = m.group(1).strip() if m else None
    for i, l in enumerate(L):
        if re.search(r"1\.EXPORTER'S NAME", l):
            nxt = [x.strip() for x in L[i + 1:i + 4] if x.strip()]
            d['exporter_name'] = re.split(r'\s{3,}', nxt[0])[0] if nxt else None
            break
    # Part I values: FOB FREIGHT INSURANCE DISCOUNT COMMISSION | DBK CLAIM [IGST AMT CESS]; next row ... RODTEP ROSCTL
    for i, l in enumerate(L):
        if '1.FOB VALUE' in l and '2.FREIGHT' in l:
            for x in L[i + 1:i + 4]:
                nm = re.findall(bp.NUM, x)
                if len(nm) >= 5:
                    v = [num(z) for z in nm]
                    d['fob_inr'], d['freight_inr'], d['insurance_inr'], d['discount_inr'], d['commission_inr'] = v[:5]
                    d['dbk_claim'] = v[5] if len(v) > 5 else None
                    d['igst_amt'] = v[6] if len(v) > 6 else None
                    break
        if '6.DEDUCTIONS' in l and 'RODTEP' in l:
            for x in L[i + 1:i + 4]:
                nm = re.findall(bp.NUM, x)
                if len(nm) >= 2:
                    d['rodtep_amt'], d['rosctl_amt'] = num(nm[-2]), num(nm[-1])
                    break
    # MAWB / HAWB (air) and CIN (EGM / gate-in)
    for i, l in enumerate(L):
        if '1.MAWB NO.' in l and '3.HAWB NO.' in l:
            cols = col_pos(l, [('mawb_no', '1.MAWB NO.'), ('mawb_date', '2.MAWB DT'), ('hawb_no', '3.HAWB NO.'),
                               ('hawb_date', '4.HAWB DT'), ('noc', 'N.O.C.')])
            right = l.find('1.SNO') if '1.SNO' in l else len(l)
            x = L[i + 1][:right] if i + 1 < len(L) else ''
            v = by_columns(x, cols)
            d['mawb_no'], d['hawb_no'] = v.get('mawb_no'), v.get('hawb_no')
            d['mawb_date'], d['hawb_date'] = iso_date(v.get('mawb_date')), iso_date(v.get('hawb_date'))
            break
    m = re.search(r'4\. CIN NO\..*\n\s*(\S+)\s+(' + DATE_S + r')\s+([A-Z0-9]{6})', tc)
    d['cin_no'], d['cin_date'], d['cin_site'] = (m.group(1), iso_date(m.group(2)), m.group(3)) if m else (None, None, None)
    # Part I J: LEO, BRC, rotation, vessel
    m = re.search(r'4\.LEO NO\.[ \t]+(\S+)', tc); d['leo_no'] = m.group(1) if m else None
    m = re.search(r'6\.LEO Date\.[ \t]+(' + DATE_S + ')', tc); d['leo_date'] = iso_date(m.group(1)) if m else None
    m = re.search(r'8\.BRC Realisation Date\s+(' + DATE_S + ')', tc); d['brc_date'] = iso_date(m.group(1)) if m else None
    m = re.search(r'11\.Rotn No\. / Date\.[ \t]+(\S+)[ \t]+(' + DATE_S + ')', tc)
    d['rotation_no'], d['rotation_date'] = (m.group(1), iso_date(m.group(2))) if m else (None, None)
    m = re.search(r'12\.Vessel Name[ \t]+(\S.*?)[ \t]*$', tc, re.M); d['vessel'] = m.group(1).strip() if m else None
    m = re.search(r'SEZ UNIT DTLS:\s*(.+)', tc); d['sez_unit'] = m.group(1).strip() if m else None
    m = re.search(r'6\.MARKS & NUMBERS\s+(.+)', tc); d['marks'] = re.sub(r'\s+', ' ', m.group(1)).strip()[:200] if m else None
    # ---- invoices (Part II)
    invs = []
    for i, l in enumerate(L):
        if 'PART - II - INVOICE DETAILS' not in l:
            continue
        blk = []
        for x in L[i + 1:]:
            if re.search(r'Page\s+\d+\s+Of', x):
                break
            blk.append(x)
        inv = {}
        for j, x in enumerate(blk):
            if '2.INVOICE No.' in x and 'INVTERM' in x:
                for y in blk[j + 1:j + 3]:
                    mm = re.match(r'\s*(\d+)\s+(\S+)\s+(\d{2}/\d{2}/\d{4})(.*)$', y)
                    if mm:
                        inv = {'inv_sno': int(mm.group(1)), 'invoice_no': mm.group(2), 'invoice_date': iso_date(mm.group(3))}
                        rest = mm.group(4)
                        tm = re.search(r'\b(FOB|CIF|CFR|C&F|CNF|CIP|CPT|DAP|DDP|DPU|EXW|FCA|FAS|CI)\s*$', rest)
                        inv['inco_term'] = tm.group(1) if tm else None
                        p = x.find('3.P.O.No'); q = x.find('4.LoC')
                        po = y[p:q].strip() if p > 0 and q > p else ''
                        inv['po_no'] = po or None
                        break
            if re.search(r"2\.BUYER'S NAME", x):
                h = x.find("2.BUYER'S NAME")
                for y in blk[j + 1:j + 3]:
                    ch = [(mm2.start(), mm2.group()) for mm2 in re.finditer(r'\S(?:.*?\S)?(?=\s{3,}|\s*$)', y)]
                    right = [c for st, c in ch if st >= min(h - 25, 60)]
                    if right:
                        inv['buyer_name'] = right[0].strip(); break
            if '1.INVOICE VALUE' in x or ('2.FOB VALUE' in x and '9.EXCHANGE RATE' in x):
                for y in blk[j + 1:j + 4]:
                    mm = re.search(r'1\s+([A-Z]{3})\s+INR\s+([\d.]+)', y)
                    nm = re.findall(bp.NUM, y)
                    if mm and len(nm) >= 4:
                        v = [num(z) for z in nm]
                        inv.update({'invoice_value': v[0], 'fob_fc': v[1], 'freight_fc': v[2], 'insurance_fc': v[3],
                                    'currency': mm.group(1), 'exchange_rate': num(mm.group(2))})
                        break
        if inv:
            invs.append(inv)
    d['invoices'] = invs
    # ---- items (Part III)
    items = []
    for i, l in enumerate(L):
        if '1INVSN' in l and '9.FOB (INR)' in l:
            for x in L[i + 1:i + 3]:
                mm = re.match(r'\s*(\d+)\s+(\d+)\s+(\d{8})\s+(.*?)\s{2,}([\d.]+)\s+([A-Z]{2,4})\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*$', x)
                if mm:
                    g = mm.groups()
                    it = {'inv_sno': int(g[0]), 'item_sno': int(g[1]), 'hs_code': g[2], 'description': g[3].strip(),
                          'qty': num(g[4]), 'uqc': g[5], 'rate_fc': num(g[6]), 'value_fc': num(g[7]),
                          'fob_inr': num(g[8]), 'pmv': num(g[9])}
                    # continuation of the description
                    k = L.index(x, i)
                    for y in L[k + 1:k + 4]:
                        if '11.DUTYAMT' in y or not y.strip():
                            break
                        it['description'] += ' ' + y.strip()
                    for j in range(k + 1, min(k + 12, len(L))):
                        if '11.DUTYAMT' in L[j] and '15.IGSTSTAT' in L[j]:
                            hdr = L[j]
                            cols = col_pos(hdr, [('duty_amt', '11.DUTYAMT'), ('cess_rate', '12.CESS RT'), ('cess_amt', '13CESAMT'),
                                                 ('dbk_claimed', '14.DBKCLMD'), ('igst_status', '15.IGSTSTAT'),
                                                 ('igst_value', '16. IGST VALUE'), ('igst_amount', '17. IGST AMOUNT'), ('scheme_code', '18SCHCOD')])
                            for y in L[j + 1:j + 4]:
                                if y.strip():
                                    toks = [(mm2.start(), mm2.group()) for mm2 in re.finditer(r'\S+', y)]
                                    for st, tok in toks:
                                        kk = min(cols, key=lambda c: abs(c[1] + 4 - st))[0]
                                        it[kk] = tok
                                    break
                            for y in L[j + 1:j + 8]:
                                if '19. SCHEME DESCRIPTION' in y:
                                    z = L[L.index(y, j) + 1]
                                    it['scheme_desc'] = re.split(r'\s{2,}', z.strip())[0]
                                    break
                            break
                    for k2 in ('duty_amt', 'cess_rate', 'cess_amt', 'igst_value', 'igst_amount'):
                        if k2 in it:
                            it[k2] = num(it[k2])
                    items.append(it)
                    break
    # drawback (Part IV A)
    dbk = {}
    for x in section(L, r'A\. DRAWBACK & ROSL CLAIM', r'B\. AA / DFIA', PAGE_HDR):
        mm = re.match(r'\s*(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)', x)
        if mm:
            dbk[(int(mm.group(1)), int(mm.group(2)))] = {'dbk_sno': mm.group(3), 'dbk_rate': num(mm.group(6)), 'dbk_amt': num(mm.group(7))}
    # RoDTEP (Part IV M)
    rod = {}
    for x in section(L, r'M\. RODTEP DETAILS', r'N\. REEXPORT|GLOSSARY', PAGE_HDR):
        mm = re.match(r'\s*(\d+)\s+(\d+)\s+([\d.]+)\s+([A-Z]{2,4})\s+(\d+)\s+([\d.]+)\s*$', x)
        if mm:
            rod[(int(mm.group(1)), int(mm.group(2)))] = num(mm.group(6))
    for it in items:
        k = (it['inv_sno'], it['item_sno'])
        it.update(dbk.get(k, {}))
        it['rodtep_value'] = rod.get(k)
    d['items'] = items
    # AA / DFIA licences (Part IV B) - two lines per licence row
    lic, unread = [], []
    bsec = section(L, r'B\. AA / DFIA LICENCE DETAILS', r'C\. JOBBING DETAILS', PAGE_HDR)
    for x in bsec:
        if 'INV SNO' in x or '9.SION' in x or not x.strip():
            continue
        mm = re.match(r'\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*?)\s{2,}(\d+)\s+([\d.]+)\s+([A-Z]{2,4})\s+([\d.]+)\s*$', x)
        if mm:
            lic.append({'inv_sno': int(mm.group(1)), 'item_sno': int(mm.group(2)), 'licence_no': mm.group(3),
                        'export_item': mm.group(4).strip(), 'exp_sno': mm.group(5), 'exp_qty': num(mm.group(6)),
                        'uqc': mm.group(7), 'fob_value': num(mm.group(8))})
        elif re.search(r'\d{5,}', x):
            unread.append(x.strip())
    d['licences'] = lic
    # containers (Part IV I, else Part I G)
    conts = {}
    for x in section(L, r'I\.CONTAINER DETAILS', r'J\.AR4 DETAILS|^\s*[J-Z]\.\s?[A-Z]|GLOSSARY|Glossary', PAGE_HDR):
        # v48e (Decision Log 4.25): the stuffing date may be empty (SB 2090303, INAJM6, 03-Apr-2026)
        mm = re.match(r'\s*(\d+)\s+([A-Z]{4}\d{7})\s+(\S+)(?:\s+(' + DATE_S + r'))?\s*$', x)
        if mm:
            conts[mm.group(2)] = {'sno': int(mm.group(1)), 'container_no': mm.group(2), 'seal_no': mm.group(3), 'stuffing_date': iso_date(mm.group(4)) if mm.group(4) else None}
    if not conts:
        for i, l in enumerate(L):
            if '1.CONTAINER' in l and '2.SEAL' in l and '3.DATE' in l:
                for x in L[i + 1:i + 30]:
                    mm = re.match(r'\s*([A-Z]{4}\d{7})\s+(\S+)\s+(?:(' + DATE_S + r')\s+)?(\d+)\b', x)   # v48e (4.25): date may be empty
                    if mm:
                        conts[mm.group(1)] = {'sno': int(mm.group(4)), 'container_no': mm.group(1), 'seal_no': mm.group(2), 'stuffing_date': iso_date(mm.group(3)) if mm.group(3) else None}
                    elif x.strip() and conts:
                        break
                break
    d['containers'] = sorted(conts.values(), key=lambda c: c['sno'])
    for c in d['containers']:
        c['iso_check'] = 'OK' if CONT_RE.fullmatch(c['container_no']) and iso6346_ok(c['container_no']) else 'CHECK DIGIT WRONG'
    # checks
    chk = []
    if d['n_items'] is not None and d['n_items'] != len(items):
        chk.append(f"items read {len(items)} <> SB {d['n_items']}")
    if d['n_inv'] is not None and d['n_inv'] != len(invs):
        chk.append(f"invoices read {len(invs)} <> SB {d['n_inv']}")
    if d['n_cont'] is not None and d['n_cont'] != len(d['containers']):
        chk.append(f"containers read {len(d['containers'])} <> SB {d['n_cont']}")
    if any(c['iso_check'] != 'OK' for c in d['containers']):
        chk.append('container check digit wrong')
    fob = sum(it.get('fob_inr') or 0 for it in items)
    if d.get('fob_inr') is not None and abs(fob - d['fob_inr']) > 1:
        chk.append(f"FOB items {fob:.2f} <> summary {d['fob_inr']}")
    sdbk = sum(v['dbk_amt'] or 0 for v in dbk.values())
    if d.get('dbk_claim') is not None and abs(sdbk - d['dbk_claim']) > 1:
        chk.append(f"DBK items {sdbk:.2f} <> summary {d['dbk_claim']}")
    srod = sum(v or 0 for v in rod.values())
    if d.get('rodtep_amt') is not None and abs(srod - d['rodtep_amt']) > 1:
        chk.append(f"RoDTEP items {srod:.2f} <> summary {d['rodtep_amt']}")
    sig = sum(it.get('igst_amount') or 0 for it in items)
    if d.get('igst_amt') is not None and abs(sig - d['igst_amt']) > 1:
        chk.append(f"IGST items {sig:.2f} <> summary {d['igst_amt']}")
    if unread:
        chk.append(f'{len(unread)} AA/DFIA licence row(s) not read')
    d['check'] = '; '.join(chk) or 'OK'
    d['igst_paid_items'] = round(sig, 2)
    d['dbk_total'], d['rodtep_total'] = round(sdbk, 2), round(srod, 2)
    return d


def parse_any(path):
    t = bp.pdf_text(path)
    if re.search(r'SB No\s+SB Date', t) or 'SHIPPING BILL SUMMARY' in t:
        return parse_sb(path, t)
    if re.search(r'BE No\s+BE Date', t):
        return parse_boe(path, t)
    raise ValueError('Not an ICEGATE Bill of Entry or Shipping Bill copy')


if __name__ == '__main__':
    import sys, json
    print(json.dumps(parse_any(sys.argv[1]), indent=1, default=str))
