#!/usr/bin/env python3
"""Normalise the 2026 source statements in ~/Downloads/year's values into a
load plan (local/2026-review/load-plan.json) for local/load-2026-sources.js.

PDF parsing lives here (pypdf); all DB writes live in the Node loader, matching
the repo's existing importer conventions.
"""
from pypdf import PdfReader
import csv, glob, json, os, re, collections

SRC = os.path.expanduser("~/Downloads/year's values")
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '2026-review')
MONEY = r'\$-?[\d,]+\.\d\d'
money = lambda s: float(str(s).replace('$', '').replace(',', ''))
iso   = lambda d: f"{d[6:10]}-{d[0:2]}-{d[3:5]}"
cents = lambda s: float(str(s).replace('$', '').replace(',', '') or 0) if str(s) not in ('0', '') else 0.0

accounts, txns = [], []
def acct(id, owner, type, name, opening, data):
    accounts.append(dict(id=id, owner=owner, type=type, name=name,
                         opening_balance=round(opening, 2), data=data))
def txn(account_id, owner, date, description, source, deposit, withdrawal, note, key):
    txns.append(dict(account_id=account_id, owner=owner, txn_date=date,
                     description=description, source=source,
                     deposit=round(deposit, 2), withdrawal=round(withdrawal, 2),
                     note=note, external_id=key))

# ───────────────────────── 1. Marcus savings ─────────────────────────
BUCKET = {'300082644643': ('marcus-emergency',  'Emergency Fund'),
          '300105832412': ('marcus-wedding',    'Wedding'),
          '300105832424': ('marcus-vacation',   'Vacation'),
          '300105832436': ('marcus-apartment',  'Apartment'),
          '300107155127': ('marcus-ring',       'Engagement Ring'),
          '300108368214': ('marcus-honeymoon',  'Honeymoon')}
OPENING = {'marcus-emergency': 1015.06}   # 12/31/2025 ending balance

def savings_rows():
    per = collections.defaultdict(list)
    meta = {}
    for f in sorted(glob.glob(f'{SRC}/savings/*.PDF')):
        full = "\n".join(p.extract_text() for p in PdfReader(f).pages)
        num  = re.search(r'Account Number\s+(\d+)', full).group(1)
        name = re.search(r'Account Name\s+(.+)', full).group(1).strip()
        begin = money(re.search(r'Beginning Balance\s+(\$[\d,.]+)', full).group(1))
        end   = money(re.search(r'Ending Balance\s+(\$[\d,.]+)', full).group(1))
        apy   = re.search(r'Annual Percentage Yield Earned\s+([\d.]+)%', full)
        rows, bal = [], None
        for blk in re.split(r'ACCOUNT ACTIVITY', full)[1:]:
            for stop in ['\nRinging in', '\nFinding financial', '©', 'See reverse', 'In Case of Errors']:
                j = blk.find(stop)
                if j > 0: blk = blk[:j]
            buf = []
            for l in [x.strip() for x in blk.split('\n') if x.strip()]:
                if l.startswith('Date Description'): continue
                m = re.match(r'^(\d\d/\d\d/\d{4})\s+(.*)$', l)
                if m: buf = [m.group(1), m.group(2)]
                elif buf: buf[1] += ' ' + l
                else: continue
                amts = re.findall(MONEY, buf[1])
                if not amts: continue
                desc = re.sub(r'\s+', ' ', re.sub(MONEY, '', buf[1])).strip()
                if 'Beginning Balance' in desc: bal = money(amts[-1]); buf = []; continue
                if 'Ending Balance' in desc: buf = []; continue
                nb = money(amts[-1])
                rows.append(dict(date=buf[0], desc=desc, amount=round(nb - bal, 2), balance=nb))
                bal = nb; buf = []
        chain = round(begin + sum(r['amount'] for r in rows), 2)
        assert abs(chain - end) < 0.005, f'{os.path.basename(f)}: {chain} != {end}'
        per[num].extend(rows)
        meta[num] = dict(name=name, apy=apy.group(1) if apy else None, latest_end=end,
                         latest_period=re.search(r'Statement Period\s+(\d{2}/\d{2}/\d{4} to \d{2}/\d{2}/\d{4})', full).group(1))
    return per, meta

SAV_SRC = re.compile(r'(?:SAV|DDA) account \*+(\d+)')
def classify_savings(desc, amount, aid):
    d = desc.upper()
    if 'INTEREST PAID' in d:            return 'Interest', 'Interest Earned'
    if 'BONUS PAID' in d:               return 'Interest', 'Referral Bonus'
    if 'GOODWILL' in d:                 return 'Adjustment', 'Goodwill Credit'
    if 'REVERSAL' in d:                 return 'Adjustment', 'Transfer Reversal'
    if 'APPLECARD' in d:                return 'Credit Card Payment', 'Apple Card'
    if 'AFFIRM' in d:                   return 'Loan Payment', 'Affirm'
    if 'TRUIST' in d:                   return 'Partner Transfer', 'Rajna — Checking'
    if 'DISCOVER (CONA)' in d:          return 'Transfer', 'Woody — Checking'
    m = SAV_SRC.search(desc)
    if m:
        other = BUCKET.get(m.group(1))
        return 'Transfer', (f'Marcus — {other[1]}' if other else f'Marcus — acct …{m.group(1)[-4:]}')
    return 'Transfer', 'Marcus Savings'

per, meta = savings_rows()
unknown_buckets = sorted(set(per) - set(BUCKET))
for num, rows in per.items():
    if num not in BUCKET: continue
    aid, label = BUCKET[num]
    acct(aid, 'woody', 'savings', f'Woody — {label} (Marcus)', OPENING.get(aid, 0.0),
         dict(institution='Marcus by Goldman Sachs', account_number=num, apy_pct=meta[num]['apy'],
              statements=dict(source='savings/*.PDF', coverage=meta[num]['latest_period'],
                              ending_balance=meta[num]['latest_end'], as_of='2026-10-31'),
              note=('Named "Online Savings" through Apr 2026, renamed "Emergency Fund" May 2026 — same account.'
                    if aid == 'marcus-emergency' else '')))
    seen = collections.Counter()
    for r in rows:
        if not r['date'].endswith('2026'): continue
        desc, src = classify_savings(r['desc'], r['amount'], aid)
        k = f"{aid}|{iso(r['date'])}|{r['amount']}|{desc}"
        seen[k] += 1
        txn(aid, 'woody', iso(r['date']), desc, src,
            r['amount'] if r['amount'] > 0 else 0.0,
            -r['amount'] if r['amount'] < 0 else 0.0,
            r['desc'], f"marcus:{k}#{seen[k]}")

# ───────────────────────── 2. Wells Fargo auto loan ─────────────────────────
pat = re.compile(r'(\d\d/\d\d/\d\d) (Online payment|Automatic loan payment) \$([\d,.]+)\s*\nPrincipal \$([\d,.]+)\s*\nInterest \$([\d,.]+)')
pays, payoffs, late = {}, {}, {}
for f in glob.glob(f'{SRC}/auto_loan/*.pdf'):
    t = PdfReader(f).pages[0].extract_text()
    po = re.search(r'Payoff as of\s+(\S+)\s+\$([\d,.]+)', t)
    if po: payoffs[po.group(1)] = money(po.group(2))
    for m in pat.finditer(t):
        pays[m.group(1)] = dict(total=money(m.group(3)), principal=money(m.group(4)), interest=money(m.group(5)))
    for m in re.finditer(r'(\d\d/\d\d/\d\d) (?:Online payment|Automatic loan payment) \$[\d,.]+\s*\nPrincipal \$[\d,.]+\s*\nInterest \$[\d,.]+\s*\nLate charges \$([\d,.]+)', t):
        late[m.group(1)] = money(m.group(2))   # part of the payment total, not an extra debit
# Anchor to the Nov 26 payoff quote (the figure Wells Fargo would honour today) and
# back-derive January: a payoff quote = principal + accrued interest, so the 01/27
# quote ($21,988.02) overstates opening principal by ~$84.53 of accrued interest.
AUTO_PAYOFF_LATEST = 14062.85
AUTO_PRINCIPAL_2026 = round(sum(p['principal'] for p in pays.values()), 2)
acct('wf-auto-loan', 'woody', 'loan', 'Woody — Wells Fargo Auto (2022 Tesla Model 3)',
     -(AUTO_PAYOFF_LATEST + AUTO_PRINCIPAL_2026),
     dict(lender='Wells Fargo Auto', account_number='1311563667', vehicle='2022 Tesla Model 3',
          apr=0.0299, monthly_payment=760.40, maturity='2028-06-15',
          statements=dict(source='auto_loan/*.pdf', as_of='2026-11-26',
                          payoff=14062.85, payoff_quotes=payoffs),
          opening_basis='back-derived: Nov 26 payoff quote 14,062.85 + 2026 principal paid 7,840.64 = 21,903.49',
          note='opening_balance is back-derived from the 2026-11-26 payoff quote so the computed balance matches what Wells Fargo would quote today. The 01/27/26 quote of $21,988.02 includes ~$84.53 of accrued interest and is NOT a clean principal figure.'))
def d2(s): return f"20{s[6:8]}-{s[0:2]}-{s[3:5]}"
for d, p in pays.items():
    txn('wf-auto-loan', 'woody', d2(d), 'Loan Payment', 'Car Note', p['total'], 0.0,
        f"Wells Fargo Auto payment (principal ${p['principal']:.2f} / interest ${p['interest']:.2f})",
        f"wfauto:pay:{d2(d)}")
    txn('wf-auto-loan', 'woody', d2(d), 'Interest', 'Auto Loan Interest', 0.0, p['interest'],
        'Interest portion of the monthly payment', f"wfauto:int:{d2(d)}")
for d, amt in late.items():
    txn('wf-auto-loan', 'woody', d2(d), 'Bill', 'Auto Loan Late Charge', 0.0, amt,
        'Late charge', f"wfauto:late:{d2(d)}")

# ───────────────────────── 3. Student loan ─────────────────────────
raw = re.sub(r'^<!DOCTYPE[^>]*>', '', open(f'{SRC}/student_loan.csv', encoding='utf-8-sig', errors='replace').read())
sl = [x for x in csv.DictReader(raw.splitlines()) if x.get('Date')]
acct('student-loan', 'woody', 'loan', 'Woody — Student Loan (balance unknown)', 0.0,
     dict(servicer='ADVS ED SERV (Advantage Education Loans)',
          statements=dict(source='student_loan.csv', coverage='2025-01-15 to 2026-11-14'),
          note='Outstanding principal is NOT in the source export — opening_balance is a placeholder 0, so this account shows payment flow only, not debt owed. Needs a balance statement.'))
for x in sl:
    if not x['Date'].endswith('2026'): continue
    pr, it, tot = abs(money(x['Principal'])), abs(money(x['Interest'])), abs(money(x['Total']))
    if x['Description'] == 'PAYMENT':
        txn('student-loan', 'woody', iso(x['Date']), 'Loan Payment', 'Student Loans', tot, 0.0,
            f"Payment (principal ${pr:.2f} / interest ${it:.2f})", f"sloan:pay:{iso(x['Date'])}")
        txn('student-loan', 'woody', iso(x['Date']), 'Interest', 'Student Loan Interest', 0.0, it,
            'Interest portion of the monthly payment', f"sloan:int:{iso(x['Date'])}")
    elif 'CAPITALIZED' in x['Description']:
        txn('student-loan', 'woody', iso(x['Date']), 'Interest', 'Capitalized Interest', 0.0, pr,
            'Capitalized interest added to principal', f"sloan:cap:{iso(x['Date'])}")

# ───────────────────────── 4. Fidelity ─────────────────────────
lines = open(f'{SRC}/fidelity_both.csv', encoding='utf-8-sig').read().splitlines()
h = next(i for i, l in enumerate(lines) if l.startswith('Run Date'))
fr = [x for x in csv.DictReader(lines[h:]) if x.get('Run Date') and re.fullmatch(r'\d\d/\d\d/\d{4}', x['Run Date'].strip())]
FID = {'ROTH IRA': ('fidelity-roth', 'Fidelity Roth IRA'),
       'Individual': ('fidelity-individual', 'Fidelity Individual'),
       'Health Savings Account': ('fidelity-hsa', 'Fidelity HSA')}
famt = lambda x: float(str(x['Amount ($)'] or 0).replace('$', '').replace(',', '').strip() or 0)
for label, (aid, nice) in FID.items():
    rows = [x for x in fr if x['Account'] == label]
    if not rows: continue
    acct(aid, 'woody', 'investment', f'Woody — {nice}', 0.0,
         dict(institution='Fidelity', account_number=rows[0]['Account Number'],
              statements=dict(source='fidelity_both.csv', coverage='2026-03-02 to 2026-11-27'),
              note='Cost/contribution basis only — the export carries no positions or market value, so the computed balance is NOT portfolio value. Jan–Feb 2026 missing from the export.'))
seen = collections.Counter()
for x in fr:
    label = x['Account']
    if label not in FID: continue
    aid, _ = FID[label]
    a, act, d = famt(x), (x['Action'] or '').upper(), iso(x['Run Date'])
    if 'YOU BOUGHT' in act or 'REINVESTMENT' in act:   continue   # internal reallocation
    if 'CONTRIBUTION' in act or 'TRANSFER RECEIVED' in act or 'PARTIC CONTR' in act:
        desc, src = 'Transfer', 'Woody — Checking'
    elif 'DIVIDEND' in act or 'INTEREST EARNED' in act:
        desc, src = 'Interest', 'Dividends & Interest'
    elif 'DISTRIBUTION' in act:
        desc, src = 'Transfer', 'Withdrawal'
    elif 'TRANSFERRED TO' in act:
        desc, src = 'Transfer', 'Internal Transfer'
    else: continue
    if abs(a) < 0.005: continue
    k = f"{aid}|{d}|{a}|{desc}"; seen[k] += 1
    txn(aid, 'woody', d, desc, src, a if a > 0 else 0.0, -a if a < 0 else 0.0,
        (x['Action'] or '').strip()[:160], f"fid:{k}#{seen[k]}")

# ───────────────────────── 8. Vanguard 401(k) ─────────────────────────
VG = []
for f in sorted(glob.glob(f'{SRC}/vanguard/*.pdf')):
    t = PdfReader(f).pages[0].extract_text()
    per = re.search(r'ACCOUNT SUMMARY:\s*(\d\d/\d\d/\d{4})\s*-\s*(\d\d/\d\d/\d{4})', t).groups()
    g = lambda label: money(re.search(label + r'\s+(-?\$[\d,]+\.\d\d)', t).group(1).replace('$',''))
    VG.append(dict(start=iso(per[0]), end=iso(per[1]), begin=g('Beginning balance'),
                   mine=g('Your contributions'), employer=g('Employer contributions'),
                   market=g(r'Market gain/loss'), fees=g(r'Fees\*'),
                   ending=money(re.search(r'Ending balance\s+(\$[\d,]+\.\d\d)', t).group(1))))
VG.sort(key=lambda q: q['start'])
vg26 = [q for q in VG if q['start'] >= '2026-01-01']
if vg26:
    open26 = vg26[0]['begin']
    acct('vanguard-401k', 'woody', 'investment', 'Woody — Vanguard 401(k)', open26,
         dict(institution='Vanguard', plan='COX ENTERPRISES, INC. 401(K) PLAN', plan_number='090535',
              allocation='90% stock / 10% bonds',
              statements=dict(source='vanguard/*.pdf', granularity='quarterly',
                              coverage=f"{vg26[0]['start']} to {vg26[-1]['end']}",
                              ending_balance=vg26[-1]['ending'], as_of=vg26[-1]['end'],
                              quarters=vg26, history=[q for q in VG if q['start'] < '2026-01-01']),
              note='Quarterly statements only - Q4 2026 not yet issued. Market-valued (the only investment account here that is). Employer match never passes through checking.'))
    for q in vg26:
        d = q['end']
        txn('vanguard-401k', 'woody', d, 'Investments', '401(k) Contribution', q['mine'], 0.0,
            f"Employee contributions, {q['start']} to {q['end']}", f"vg401k:mine:{d}")
        txn('vanguard-401k', 'woody', d, 'Investments', '401(k) Employer Match', q['employer'], 0.0,
            f"Employer contributions, {q['start']} to {q['end']}", f"vg401k:emp:{d}")
        txn('vanguard-401k', 'woody', d, 'Interest', 'Market Gain/Loss',
            q['market'] if q['market'] > 0 else 0.0, -q['market'] if q['market'] < 0 else 0.0,
            f"Market gain/loss, {q['start']} to {q['end']}", f"vg401k:mkt:{d}")
        txn('vanguard-401k', 'woody', d, 'Bill', 'Plan Fees', 0.0, -q['fees'] if q['fees'] < 0 else q['fees'],
            f"Plan fees, {q['start']} to {q['end']}", f"vg401k:fee:{d}")
    chain = round(open26 + sum(q['mine'] + q['employer'] + q['market'] + q['fees'] for q in vg26), 2)
    assert abs(chain - vg26[-1]['ending']) < 0.005, f'401k chain {chain} != {vg26[-1]["ending"]}'
    print(f"\n401(k): {open26:,.2f} -> {vg26[-1]['ending']:,.2f} over {len(vg26)} quarters"
          f" | mine {sum(q['mine'] for q in vg26):,.2f} | employer {sum(q['employer'] for q in vg26):,.2f}"
          f" | market {sum(q['market'] for q in vg26):,.2f} | fees {sum(q['fees'] for q in vg26):,.2f}")

json.dump(dict(accounts=accounts, transactions=txns,
               unknown_marcus_accounts=unknown_buckets),
          open(f'{OUT}/load-plan.json', 'w'), indent=1)
print(f"accounts: {len(accounts)}   transactions: {len(txns)}")
by = collections.Counter(t['account_id'] for t in txns)
for a in accounts:
    print(f"  {a['id']:22} {a['type']:11} open {a['opening_balance']:>11,.2f}  rows {by[a['id']]:>4}")
if unknown_buckets:
    print("\n  ⚠ Marcus account numbers seen but not mapped:", unknown_buckets)

# ───────────────────────── 5. woody-checking backfill (Discover) ─────────────────────────
import sqlite3
DB = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'dashboard.db')
con = sqlite3.connect(f'file:{DB}?mode=ro', uri=True)
DB_FIRST = '2026-03-03'   # first woody-checking row already in the ledger

CHK_RULES = [
    ('PAYROLL ACH from COX',            'Paycheck',            'Direct Deposit'),
    ('ACH Withdrawal APPLECARD',        'Credit Card Payment', 'Apple Card'),
    ('ACH Withdrawal CAPITAL ONE',      'Credit Card Payment', 'Capital One'),
    ('ACH Withdrawal CHASE CREDIT',     'Credit Card Payment', 'Chase Card'),
    ('ACH Withdrawal CITI AUTOPAY',     'Credit Card Payment', 'Citi Card'),
    ('ACH Withdrawal GOLDMAN SACHS',    'Savings',             'Marcus Savings'),
    ('ACH Deposit From Goldman Sachs',  'Transfer',            'Marcus Savings'),
    ('ACH Withdrawal FID BKG SVC',      'Investments',         'Fidelity'),
    ('ACH Deposit From NATL FIN SVC',   'Adjustment',          'Fidelity Verification'),
    ('ACH Withdrawal NATL FIN SVC',     'Adjustment',          'Fidelity Verification'),
    ('ACH Withdrawal FUNDRISE',         'Savings',             'Fundrise'),
    ('ACH Withdrawal IPHONE-CITIZLOAN', 'Loan Payment',        'iPhone Upgrade Program'),
    ('ACH Withdrawal Wells Fargo',      'Loan Payment',        'Car Note'),
    ('ACH Returned to ADVS ED SERV',    'Adjustment',          'Student Loans'),
    ('ADVS ED SERV',                    'Loan Payment',        'Student Loans'),
    ('AFFIRM',                          'Loan Payment',        'Affirm'),
    ('ACH Withdrawal SMILES FOREVER',   'Bill',                'Smiles Forever'),
    ('ACH Withdrawal PROG PREMIER',     'Bill',                'Progressive Car Insurance'),
    ('AMAZON PRIME',                    'Bill',                'Amazon Prime'),
    ('AMAZON MKTPL',                    'Misc',                'Amazon Marketplace'),
    ('AMAZON',                          'Misc',                'Amazon Marketplace'),
    ('APPLE.COM/BILL',                  'Bill',                'Apple'),
    ('AHS AHS.COM',                     'Bill',                'Ahs Ahs.Com'),
    ('CASH APP',                        'Bill',                'Cashapp'),
    ('Cash App',                        'Bill',                'Cashapp'),
    ('Debit Card Cashback Bonus',       'Adjustment',          'Cashback Bonus'),
    ('PUBLIX',                          'Groceries',           'Publix'),
    ('KROGER',                          'Groceries',           'Kroger'),
    ('ALDI',                            'Groceries',           'Aldi'),
    ('BACK IN THE GAM',                 'Misc',                'Back In The Game Physical Therapy'),
    ('RED LOBSTER',                     'Food',                'Red Lobster'),
    ('BAR TACO',                        'Food',                'Bar Taco'),
    ('QT 7',                            'Transportation',      'QuikTrip'),
    ('SQ *',                            'Food',                None),
    ('SHREE SAI',                       'Food',                'Shree Sai Hanuman'),
]
def classify_checking(desc, is_credit):
    d = desc.strip()
    if d.startswith('Zelle Payment From'):
        who = d.replace('Zelle Payment From', '').strip()
        if 'RUWAIDA' in who.upper(): return 'Partner Transfer', 'Rajna Zelle'
        return 'Zelle', 'Zelle transfer'
    if d.startswith('Zelle Payment To'):
        who = d.replace('Zelle Payment To', '').strip()
        if 'RUWAIDA' in who.upper(): return 'Partner Transfer', 'Rajna Zelle'
        return 'Zelle', 'Zelle transfer'
    for needle, cat, src in CHK_RULES:
        if needle.upper() in d.upper():
            return cat, (src or re.sub(r'^SQ \*', '', d).title()[:60])
    return ('Deposit' if is_credit else 'Misc'), d.title()[:60]

dr = list(csv.DictReader(open(f'{SRC}/woody_discover.csv', newline='', encoding='utf-8-sig')))
for x in dr: x['_iso'] = iso(x['Transaction Date'])
gap   = [x for x in dr if x['_iso'] < DB_FIRST]
overlap = [x for x in dr if x['_iso'] >= DB_FIRST]

# overlap: keep only rows with no plausible existing match (same side, same amount, ±3 days)
missing = []
for x in overlap:
    cr, db_ = cents(x['Credit']), cents(x['Debit'])
    amt, col = (cr, 'deposit') if cr else (db_, 'withdrawal')
    hit = con.execute(
        f"SELECT COUNT(*) FROM transactions WHERE deleted_at IS NULL AND account_id='woody-checking'"
        f" AND txn_date BETWEEN date(?,'-3 day') AND date(?,'+3 day') AND abs({col}-?)<0.005",
        (x['_iso'], x['_iso'], amt)).fetchone()[0]
    if not hit: missing.append(x)

seen = collections.Counter()
def add_checking(x, tag):
    cr, db_ = cents(x['Credit']), cents(x['Debit'])
    desc, src = classify_checking(x['Transaction Description'], bool(cr))
    k = f"woody-checking|{x['_iso']}|{cr or -db_}|{desc}"
    seen[k] += 1
    txn('woody-checking', 'woody', x['_iso'], desc, src, cr, db_,
        x['Transaction Description'].strip()[:160], f"disc:{tag}:{k}#{seen[k]}")
for x in gap: add_checking(x, 'gap')
# NOTE: the Mar-Nov overlap is deliberately NOT inserted. The ledger's existing
# woody-checking rows came from a curated/aggregated source (e.g. paychecks are
# recorded merged: $3,221.66 where this CSV shows separate $2,474.99 deposits), so
# row-level amount matching misfires badly (181 false "missing" vs a true 56-row,
# $1,731.32 aggregate delta). Replacing that window wholesale is a separate decision.

# ───────────────────────── 6. Apple Card backfill ─────────────────────────
APPLE_CAT = {'Restaurants': 'Food', 'Grocery': 'Groceries', 'Gas': 'Transportation',
             'Entertainment': 'Fun', 'Transportation': 'Transportation', 'Airlines': 'Transportation',
             'Hotels': 'Transportation', 'Govt-services-parking': 'Transportation',
             'Medical': 'Misc', 'Shopping': 'Misc', 'Other': 'Misc', 'Alcohol': 'Fun',
             'Insurance': 'Bill', 'Utilities': 'Bill', 'Payment': 'Credit Card Payment',
             'Interest': 'Interest', 'Installment': 'Loan Payment',
             'Debit': 'Adjustment', 'Credit': 'Adjustment'}
APPLE_FIRST = con.execute(
    "SELECT MIN(txn_date) FROM transactions WHERE deleted_at IS NULL AND account_id='woody-apple-card'").fetchone()[0]
ar = list(csv.DictReader(open(f'{SRC}/woody_apple.csv', newline='', encoding='utf-8-sig')))
seen = collections.Counter()
for x in ar:
    d = iso(x['Transaction Date'])
    if d >= APPLE_FIRST: continue
    a = money(x['Amount (USD)'])
    cat = APPLE_CAT.get(x['Category'], 'Misc')
    src = (x['Merchant'] or x['Description']).strip()[:80]
    if cat == 'Credit Card Payment': src = 'Woody — Checking'
    k = f"woody-apple-card|{d}|{a}|{cat}"; seen[k] += 1
    txn('woody-apple-card', 'woody', d, cat, src,
        -a if a < 0 else 0.0, a if a > 0 else 0.0,
        f"Apple Card · {x['Category']}/{x['Type']}", f"apple:{k}#{seen[k]}")

# ───────────────────────── 7. Row-level fixes ─────────────────────────
fixes = []
row = con.execute(
    "SELECT id, txn_date, withdrawal FROM transactions WHERE deleted_at IS NULL"
    " AND account_id='woody-checking' AND source='Cashapp' AND abs(withdrawal-131.0)<0.005").fetchone()
if row:
    fixes.append(dict(kind='split_cashapp', id=row[0], was=dict(txn_date=row[1], withdrawal=row[2]),
        into=[dict(txn_date='2026-09-19', withdrawal=103.00, note='CASH APP*CASH A'),
              dict(txn_date='2026-09-21', withdrawal=28.00,  note='ACH Withdrawal Cash App Woody Mont')]))

plan = json.load(open(f'{OUT}/load-plan.json'))
plan.update(accounts=accounts, transactions=txns, fixes=fixes,
            checking_gap_count=len(gap), checking_missing_count=len(missing),
            apple_backfill_before=APPLE_FIRST)
json.dump(plan, open(f'{OUT}/load-plan.json', 'w'), indent=1)
print(f"\nchecking gap rows (pre {DB_FIRST}): {len(gap)}")
print(f"checking rows missing from overlap:  {len(missing)}")
print(f"apple backfill rows (pre {APPLE_FIRST}): {sum(1 for t in txns if t['account_id']=='woody-apple-card')}")
print(f"row fixes: {len(fixes)}")
print(f"\nTOTAL transactions in plan: {len(txns)}")
