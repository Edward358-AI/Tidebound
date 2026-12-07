"""Extract ETD "Leaving" on/off events per (station, destination, platform) from backend etd NDJSON logs.
usage: python -I etd_events.py OUT_JSON LOG1 [LOG2 ...]
Times are the feed's own clock (root.date + root.time, Pacific), as seconds since local midnight of 12/04/2026."""
import json, sys, datetime

out_path, logs = sys.argv[1], sys.argv[2:]
BASE = datetime.datetime(2026, 12, 4)
events = []  # [stn, dest, platform, color, length, on_t, off_t]
open_ = {}  # key -> [on_t, color, length, last_seen_t]
last_ft = None
polls = 0
for path in logs:
    with open(path, encoding="utf-8") as f:
        for line in f:
            try:
                rec = json.loads(line)
                root = json.loads(rec["payload"])["root"]
            except Exception:
                continue
            try:
                ft = datetime.datetime.strptime(root["date"] + " " + root["time"].rsplit(" ", 1)[0], "%m/%d/%Y %I:%M:%S %p")
            except Exception:
                continue
            t = (ft - BASE).total_seconds()
            if last_ft is not None and t <= last_ft:
                continue  # same feed generation polled twice
            if last_ft is not None and t - last_ft > 120:
                open_.clear()  # gap in logging: drop open intervals
            last_ft = t
            polls += 1
            present = {}
            for s in root.get("station", []):
                for e in s.get("etd", []) or []:
                    for est in e.get("estimate", []) or []:
                        if est.get("minutes") == "Leaving":
                            present[(s["abbr"], e["abbreviation"], est.get("platform"))] = (est.get("color"), est.get("length"))
            for k, (color, length) in present.items():
                if k in open_:
                    open_[k][3] = t
                else:
                    open_[k] = [t, color, length, t]
            for k in [k for k in open_ if k not in present]:
                on_t, color, length, last_seen = open_.pop(k)
                events.append([k[0], k[1], k[2], color, length, on_t, t, last_seen])
json.dump({"polls": polls, "events": events}, open(out_path, "w"))
print(polls, "feed generations,", len(events), "Leaving intervals")
