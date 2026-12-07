"""Observed A->B intervals: ETD 'Leaving' OFF at A  ->  'Leaving' ON at B, same destination, in order.
usage: python -I pair_runs.py events.json"""
import json, sys, statistics, collections

ev = json.load(open(sys.argv[1]))["events"]
off = collections.defaultdict(list)  # (stn, dest) -> sorted OFF times
on = collections.defaultdict(list)
for stn, dest, plat, color, length, on_t, off_t, last_seen in ev:
    off[(stn, dest)].append(off_t)
    on[(stn, dest)].append(on_t)
for d in (off, on):
    for k in d:
        d[k].sort()

SB = ["SFIA", "MLBR", "DALY"]
NB_SF = ["RICH", "ANTC", "PITT", "BERY", "DUBL"]
PAIRS = [
    # calibration (maintainer GPX, true moving time in s)
    ("FTVL", "COLS", ["DUBL", "BERY"], 161), ("COLS", "SANL", ["DUBL", "BERY"], 215),
    ("SANL", "BAYF", ["DUBL", "BERY"], 187), ("BAYF", "CAST", ["DUBL"], 248),
    ("BALB", "DALY", ["SFIA", "MLBR"], None), ("DALY", "BALB", NB_SF, None),
    ("DALY", "COLM", ["SFIA", "MLBR"], None), ("COLM", "DALY", NB_SF, None),
    ("GLEN", "BALB", SB, None), ("BALB", "GLEN", NB_SF, None),
    ("24TH", "GLEN", SB, None), ("GLEN", "24TH", NB_SF, None),
    ("MONT", "POWL", SB, None), ("POWL", "MONT", NB_SF, None),
    ("POWL", "CIVC", SB, None), ("CIVC", "POWL", NB_SF, None),
    ("WOAK", "EMBR", SB, None), ("EMBR", "WOAK", NB_SF, None),
    ("WOAK", "12TH", ["RICH", "ANTC", "PITT"], None), ("12TH", "WOAK", ["SFIA", "MLBR", "DALY"], None),
    ("WOAK", "LAKE", ["BERY", "DUBL"], None), ("LAKE", "WOAK", ["DALY"], None),
    ("12TH", "LAKE", ["BERY"], None), ("LAKE", "12TH", ["RICH"], None),
    ("12TH", "19TH", ["RICH", "ANTC", "PITT"], None), ("19TH", "12TH", ["BERY", "SFIA", "MLBR", "DALY"], None),
    ("19TH", "MCAR", ["RICH", "ANTC", "PITT"], None), ("MCAR", "19TH", ["BERY", "SFIA", "MLBR", "DALY"], None),
    ("MCAR", "ROCK", ["ANTC", "PITT", "CONC"], None), ("ROCK", "MCAR", ["SFIA", "MLBR", "DALY"], None),
    ("ROCK", "ORIN", ["ANTC", "PITT", "CONC"], None), ("ORIN", "ROCK", ["SFIA", "MLBR", "DALY"], None),
    ("MCAR", "ASHB", ["RICH"], None), ("ASHB", "MCAR", ["BERY", "MLBR", "SFIA", "DALY"], None),
    ("CAST", "WDUB", ["DUBL"], None), ("WDUB", "CAST", ["DALY"], None),
    ("CAST", "BAYF", ["DALY"], None), ("WDUB", "DUBL", ["DUBL"], None),
    ("NCON", "PITT", ["ANTC"], None), ("PITT", "NCON", ["SFIA", "MLBR", "DALY"], None),
    ("WARM", "MLPT", ["BERY"], None), ("MLPT", "WARM", ["RICH", "DALY"], None),
    ("SSAN", "SBRN", ["SFIA", "MLBR"], None), ("SBRN", "SSAN", NB_SF, None),
]
print(f"{'pair':12} {'n':>4} {'p25':>5} {'med':>5} {'p75':>5}  true  offset")
for a, b, dests, true in PAIRS:
    xs = []
    for d in dests:
        A, B = off.get((a, d), []), on.get((b, d), [])
        j = 0
        for i, ta in enumerate(A):
            while j < len(B) and B[j] <= ta:
                j += 1
            if j == len(B):
                break
            tb = B[j]
            nxt = A[i + 1] if i + 1 < len(A) else 1e18
            if 30 < tb - ta < 900 and nxt > tb:
                xs.append(tb - ta)
    if len(xs) < 5:
        print(f"{a}->{b:6} n={len(xs)}")
        continue
    q = statistics.quantiles(xs, n=4)
    med = statistics.median(xs)
    extra = f"{true:5d} {true - med:+6.0f}" if true else ""
    print(f"{a+'->'+b:12} {len(xs):4d} {q[0]:5.0f} {med:5.0f} {q[2]:5.0f}  {extra}")
