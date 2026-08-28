#!/usr/bin/env python3
"""Fast concurrent OKX data fetcher for backtest."""
import json, os, sys, time, urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed

PAIRS = ["SOL", "ADA", "PEPE", "OP", "NEAR", "INJ", "DOGE", "ARB"]

def fetch_candles(inst_id, bar, total, max_workers=5):
    """Fetch candles from OKX with concurrent pagination."""
    all_rows = []
    after = 0
    page_size = 100
    max_batches = (total // page_size) + 1

    # First, get latest batch
    url = f"https://www.okx.com/api/v5/market/candles?instId={inst_id}&bar={bar}&limit={page_size}"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    resp = urllib.request.urlopen(req, timeout=10)
    data = json.loads(resp.read())["data"]
    if not data:
        return []
    all_rows.extend(data)
    after = int(data[-1][0]) - 1

    # Now paginate with history endpoint
    def fetch_page(a):
        url = f"https://www.okx.com/api/v5/market/history-candles?instId={inst_id}&bar={bar}&limit={page_size}&after={a}"
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        resp = urllib.request.urlopen(req, timeout=10)
        return json.loads(resp.read())["data"]

    # Sequential pagination (OKX may rate-limit parallel requests)
    for batch in range(1, max_batches):
        try:
            data = fetch_page(after)
            if not data:
                break
            all_rows.extend(data)
            after = int(data[-1][0]) - 1
            if len(data) < page_size:
                break
            time.sleep(0.08)
        except Exception as e:
            print(f"    Batch {batch} error: {e}")
            time.sleep(0.5)
            continue

    return all_rows

def save_klines(pair, tf, raw_rows):
    """Save raw OKX rows to our JSON format."""
    path = f"/tmp/cand-{pair}-{tf}.json"
    seen = set()
    times, opens, highs, lows, closes, vols = [], [], [], [], [], []

    # Sort ascending
    rows = sorted(raw_rows, key=lambda r: int(r[0]))
    for r in rows:
        t = int(r[0])
        if t in seen:
            continue
        seen.add(t)
        times.append(t)
        opens.append(float(r[1]))
        highs.append(float(r[2]))
        lows.append(float(r[3]))
        closes.append(float(r[4]))
        vols.append(float(r[5]))

    data = {"time": times, "open": opens, "high": highs, "low": lows, "close": closes, "vol": vols}
    with open(path, "w") as f:
        json.dump(data, f)
    return len(times)

def main():
    targets = {
        "Min1": 45000,  # 30 days of 1m
        "Min5": 9000,   # 30 days of 5m
    }

    for pair in PAIRS:
        inst_id = f"{pair}-USDT"
        print(f"\n{'='*50}")
        print(f"  {pair}")
        print(f"{'='*50}")

        for tf, total in targets.items():
            path = f"/tmp/cand-{pair}-{tf}.json"
            if os.path.exists(path):
                sz = os.path.getsize(path)
                if sz > 100:
                    print(f"  {tf}: already cached ({sz} bytes)")
                    continue

            bar = "1m" if "1" in tf else "5m"
            print(f"  {tf}: fetching ~{total} candles...")
            t0 = time.time()
            rows = fetch_candles(inst_id, bar, total)
            elapsed = time.time() - t0
            if rows:
                n = save_klines(pair, tf, rows)
                import datetime
                oldest = datetime.datetime.fromtimestamp(int(rows[-1][0])/1000, tz=datetime.timezone.utc)
                newest = datetime.datetime.fromtimestamp(int(rows[0][0])/1000, tz=datetime.timezone.utc)
                print(f"  {tf}: {n} candles, {(newest-oldest).days} days, {elapsed:.1f}s")
            else:
                print(f"  {tf}: FAILED — no data")

    print("\nDone!")

if __name__ == "__main__":
    main()
