#!/usr/bin/env python3
"""Export the trading record into data/port/ so a ported project starts warm.

Reads only public Convex queries (no credentials, no writes). Every file written
here is byte-for-byte what the deployment returned, so the bundle can be diffed
against a later pull.
"""
import gzip
import json
import os
import shutil
import sys
import time
import urllib.request

DEPLOYMENT = "https://tacit-cow-15.convex.cloud"
OUT = "data/port"
NOW = int(time.time() * 1000)
DAY = 86_400_000


def call(path, args=None, retries=3):
    body = json.dumps({"path": path, "args": args or {}, "format": "json"}).encode()
    last = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(
                f"{DEPLOYMENT}/api/query",
                data=body,
                headers={"Content-Type": "application/json"},
            )
            with urllib.request.urlopen(req, timeout=90) as r:
                payload = json.loads(r.read().decode())
            if payload.get("status") != "success":
                raise RuntimeError(f"{path}: {payload.get('errorMessage')}")
            return payload["value"]
        except Exception as e:  # noqa: BLE001 - retry then surface
            last = e
            time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(f"{path} failed after {retries}: {last}")


def write_json(rel, value):
    path = os.path.join(OUT, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        json.dump(value, f, indent=None, separators=(",", ":"))
        f.write("\n")
    print(f"  {rel:<34} {os.path.getsize(path):>9,} bytes")
    return path


def window(rows, field="entryTime"):
    ts = [r.get(field) for r in rows if isinstance(r.get(field), (int, float))]
    if not ts:
        return None
    return {"from": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(min(ts) / 1000)),
            "to": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(max(ts) / 1000))}


def main():
    os.makedirs(OUT, exist_ok=True)
    print(f"exporting from {DEPLOYMENT}")

    # ── ledgers ────────────────────────────────────────────────────────────
    live = call("liveEngine:getLiveTradesRaw")
    paper = call("paperTrading:getAllTradesRaw")
    open_live = call("liveEngine:getLiveOpenTrades")
    write_json("trades/live.json", live)
    write_json("trades/paper.json", paper)
    write_json("trades/open-live.json", open_live)

    # ── config for both books ──────────────────────────────────────────────
    write_json("config/paper.json", call("strategyEngine:getConfig", {"book": "paper"}))
    write_json("config/live.json", call("strategyEngine:getConfig", {"book": "live"}))

    # ── book state the new project would otherwise relearn ─────────────────
    state = {
        "breaker": call("strategyEngine:getBreakerState"),
        "sessionBreaker": call("strategyEngine:getSessionBreakerState"),
        "coinPriority": call("strategyEngine:getCoinProfitState"),
        "strategyStates": call("strategyEngine:getAllStrategyStates"),
        "liveClosedStats": call("liveEngine:getLiveClosedStats"),
        "liveBreakerEvents": call("liveEngine:getLiveBreakerEvents", {"limit": 100}),
    }
    write_json("state/book.json", state)

    # ── down-block forward test (the veto record) ──────────────────────────
    dbf = {
        "forward": call("downBlockShadow:getDownBlockForward"),
        "monitor": call("downBlockShadow:getDownBlockMonitor"),
        "tail": call("downBlockShadow:getDownBlockTail"),
    }
    write_json("state/down-block.json", dbf)

    # ── decision log, paged backwards 14 days, gzipped ────────────────────
    since = NOW - 14 * DAY
    rows, before, capped = [], None, False
    page_no = 0
    while True:
        page = call("strategyEngine:getSignalsPage",
                    {"limit": 2000, **({"before": before} if before else {})})
        page_no += 1
        if not page:
            break
        rows.extend(page)
        oldest = min((r.get("timestamp") or r.get("_creationTime") or NOW) for r in page)
        print(f"  signals page {page_no}: {len(page):>5} rows, oldest {time.strftime('%m-%d %H:%M', time.gmtime(oldest / 1000))}")
        if oldest <= since:
            rows = [r for r in rows if (r.get("timestamp") or r.get("_creationTime") or 0) >= since]
            break
        if len(rows) >= 70000:
            capped = True
            break
        before = oldest
        if len(page) < 2000:
            break
    sig_path = os.path.join(OUT, "signals.jsonl.gz")
    with gzip.open(sig_path, "wt", compresslevel=9) as f:
        for r in rows:
            f.write(json.dumps(r, separators=(",", ":")) + "\n")
    print(f"  signals.jsonl.gz{'':<18} {os.path.getsize(sig_path):>9,} bytes  ({len(rows)} rows)")

    # ── kline cache: the warmup bars, verbatim ────────────────────────────
    src, dst = "data/klines", os.path.join(OUT, "klines")
    if os.path.isdir(src):
        os.makedirs(dst, exist_ok=True)
        n = 0
        for name in sorted(os.listdir(src)):
            if name.endswith(".json"):
                shutil.copy2(os.path.join(src, name), os.path.join(dst, name))
                n += 1
        print(f"  klines/{'':<26} {n} files")
    else:
        n = 0
        print("  klines/ MISSING - skipped")

    manifest = {
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(NOW / 1000)),
        "deployment": DEPLOYMENT,
        "ledgers": {
            "live": {"rows": len(live), "closed": sum(1 for r in live if r.get("status") == "closed"), "window": window(live)},
            "paper": {"rows": len(paper), "closed": sum(1 for r in paper if r.get("status") == "closed"), "window": window(paper),
                       "books": {b: sum(1 for r in paper if (r.get("book") or "main") == b) for b in sorted({(r.get("book") or "main") for r in paper})}},
            "openLive": len(open_live),
        },
        "signals": {"rows": len(rows), "since": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(since / 1000)), "capped": capped},
        "klines": {"files": n, "dir": "data/port/klines"},
        "note": "Public-query dump. No credentials, no account document. Restore with `cp -r data/port/klines/. data/klines/`.",
    }
    write_json("manifest.json", manifest)
    total = sum(os.path.getsize(os.path.join(dp, f)) for dp, _, fs in os.walk(OUT) for f in fs)
    print(f"\ntotal {total/1e6:.1f} MB in {OUT}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
