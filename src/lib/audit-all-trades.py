#!/usr/bin/env python3
"""Full audit of all closed trades across all 5 books."""
import json, sys
from datetime import datetime, timezone, timedelta

PHT = timezone(timedelta(hours=8))

with open("/tmp/all_trades.json") as f:
    d = json.load(f)

trades = d["trades"]
books = {}
for t in trades:
    b = t["book"]
    if b not in books:
        books[b] = []
    books[b].append(t)

grand_pnl = 0
grand_wins = 0
grand_losses = 0

for book in ["main", "shadow", "volume-spike", "retest", "meanrev"]:
    bt = books.get(book, [])
    closed = [t for t in bt if t["status"] == "closed"]
    wins = [t for t in closed if (t.get("pnlUsd", 0) or 0) > 0]
    losses = [t for t in closed if (t.get("pnlUsd", 0) or 0) < 0]
    total_pnl = sum(t.get("pnlUsd", 0) or 0 for t in closed)
    grand_pnl += total_pnl
    grand_wins += len(wins)
    grand_losses += len(losses)

    print(f"\n{'='*90}")
    print(f"  {book.upper()} — {len(closed)} closed, {len(wins)}W/{len(losses)}L, PnL: ${total_pnl:+.2f}")
    print(f"{'='*90}")

    for i, t in enumerate(closed):
        coin = t["coin"]
        side = t["type"]
        pnl = t.get("pnlUsd", 0) or 0
        signal = t.get("signalTime", 0)
        entry = t.get("entryTime", 0)
        exit_ = t.get("exitTime", 0)
        reason = t.get("reason", "")
        peakR = t.get("trailPeakR", 0) or 0

        delay_min = 0
        if signal and entry:
            delay_min = (entry - signal) / 60000

        if entry:
            entry_dt = datetime.fromtimestamp(entry / 1000, tz=PHT)
            hour = entry_dt.hour
            if 8 <= hour < 15:
                session = "asia"
            elif 15 <= hour < 21:
                session = "london"
            elif 21 <= hour or hour < 2:
                session = "ny"
            else:
                session = "late"
        else:
            session = "?"
            entry_dt = None

        signal_str = (
            datetime.fromtimestamp(signal / 1000, tz=PHT).strftime("%b %d %I:%M%p")
            if signal
            else "?"
        )
        entry_str = (
            datetime.fromtimestamp(entry / 1000, tz=PHT).strftime("%b %d %I:%M%p")
            if entry
            else "?"
        )
        exit_str = (
            datetime.fromtimestamp(exit_ / 1000, tz=PHT).strftime("%b %d %I:%M%p")
            if exit_
            else "?"
        )

        entry_price = t.get("entryPrice", 0)
        sl_price = t.get("slPrice", 0)
        exit_price = t.get("exitPrice", 0)
        leverage = t.get("leverage", 0)

        verdict = "✅" if pnl > 0 else ("❌" if pnl < 0 else "➖")
        delay_flag = " ⚠️DELAY" if delay_min > 5 else ""

        print(
            f"  {verdict} {coin:10} {side:5} ${pnl:+8.2f} | "
            f"sig:{signal_str} → entry:{entry_str} → exit:{exit_str} | "
            f"delay:{delay_min:.1f}m{delay_flag} | "
            f"reason:{reason} | peakR:{peakR:.1f} | "
            f"sess:{session} | entry:${entry_price} | "
            f"SL:${sl_price} | exit:${exit_price} | {leverage}x"
        )

print(f"\n{'='*90}")
print(f"  GRAND TOTAL: {grand_wins + grand_losses} trades, {grand_wins}W/{grand_losses}L, PnL: ${grand_pnl:+.2f}")
print(f"{'='*90}")

# === VOLUME-SPIKE DEEP DIVE ===
print(f"\n{'='*90}")
print(f"  VOLUME-SPIKE DEEP ANALYSIS")
print(f"{'='*90}")

vs = [t for t in trades if t["book"] == "volume-spike" and t["status"] == "closed"]
delays = []
for t in vs:
    signal = t.get("signalTime", 0)
    entry = t.get("entryTime", 0)
    if signal and entry:
        delays.append((entry - signal) / 60000)

if delays:
    print(f"  Entry delays: avg={sum(delays)/len(delays):.1f}m, max={max(delays):.1f}m, min={min(delays):.1f}m")
    over_5 = sum(1 for d in delays if d > 5)
    over_3 = sum(1 for d in delays if d > 3)
    print(f"  Delays >3min: {over_3}/{len(delays)}, >5min: {over_5}/{len(delays)}")

# Session breakdown
sess_data = {}
for t in vs:
    entry = t.get("entryTime", 0)
    if entry:
        dt = datetime.fromtimestamp(entry / 1000, tz=PHT)
        hour = dt.hour
        if 8 <= hour < 15:
            s = "asia"
        elif 15 <= hour < 21:
            s = "london"
        elif 21 <= hour or hour < 2:
            s = "ny"
        else:
            s = "late"
    else:
        s = "?"
    if s not in sess_data:
        sess_data[s] = {"wins": 0, "losses": 0, "pnl": 0}
    pnl = t.get("pnlUsd", 0) or 0
    if pnl > 0:
        sess_data[s]["wins"] += 1
    elif pnl < 0:
        sess_data[s]["losses"] += 1
    sess_data[s]["pnl"] += pnl

print(f"\n  Session breakdown:")
for s, v in sess_data.items():
    total = v["wins"] + v["losses"]
    wr = (v["wins"] / total * 100) if total > 0 else 0
    print(f"    {s:8}: {v['wins']}W/{v['losses']}L ({wr:.0f}% WR) PnL: ${v['pnl']:+.2f}")

# Direction breakdown
for direction in ["LONG", "SHORT"]:
    dt = [t for t in vs if t.get("type") == direction]
    dw = sum(1 for t in dt if (t.get("pnlUsd", 0) or 0) > 0)
    dl = sum(1 for t in dt if (t.get("pnlUsd", 0) or 0) < 0)
    dpnl = sum(t.get("pnlUsd", 0) or 0 for t in dt)
    print(f"\n  {direction}: {dw}W/{dl}L, PnL: ${dpnl:+.2f}")

# Per coin breakdown
print(f"\n  Per-coin breakdown:")
coin_data = {}
for t in vs:
    c = t["coin"]
    if c not in coin_data:
        coin_data[c] = {"wins": 0, "losses": 0, "pnl": 0}
    pnl = t.get("pnlUsd", 0) or 0
    if pnl > 0:
        coin_data[c]["wins"] += 1
    elif pnl < 0:
        coin_data[c]["losses"] += 1
    coin_data[c]["pnl"] += pnl

for c, v in sorted(coin_data.items(), key=lambda x: -x[1]["pnl"]):
    total = v["wins"] + v["losses"]
    wr = (v["wins"] / total * 100) if total > 0 else 0
    print(f"    {c:10}: {v['wins']}W/{v['losses']}L ({wr:.0f}% WR) PnL: ${v['pnl']:+.2f}")

# === CROSS-BOOK ANALYSIS ===
print(f"\n{'='*90}")
print(f"  CROSS-BOOK ANALYSIS — What can bleeding books learn from winners?")
print(f"{'='*90}")

# Delay distribution across all books
print(f"\n  Delay distribution (signal→entry):")
all_delays = []
for t in trades:
    signal = t.get("signalTime", 0)
    entry = t.get("entryTime", 0)
    if signal and entry and signal > 0 and entry > 0:
        all_delays.append(((entry - signal) / 60000, t["book"]))

bins = [(0, 2), (2, 5), (5, 10), (10, 30), (30, 60), (60, 999)]
for lo, hi in bins:
    in_bin = [(d, b) for d, b in all_delays if lo <= d < hi]
    if in_bin:
        books_in = set(b for _, b in in_bin)
        print(f"    {lo:3d}-{hi:3d}m: {len(in_bin):3d} trades ({', '.join(sorted(books_in))})")

# Cross-book: trades that entered at same coin/time
print(f"\n  Same-coin cross-book entries (within 30min):")
coins_seen = {}
for t in sorted(trades, key=lambda x: x.get("entryTime", 0)):
    coin = t["coin"]
    entry = t.get("entryTime", 0)
    if not entry:
        continue
    if coin not in coins_seen:
        coins_seen[coin] = []
    # Check if any previous entry for same coin was within 30min
    for prev_entry, prev_book, prev_side, prev_pnl in coins_seen[coin]:
        diff = abs(entry - prev_entry) / 60000
        if diff < 30:
            print(f"    {coin}: {prev_book}({prev_side})@{datetime.fromtimestamp(prev_entry/1000, tz=PHT).strftime('%I:%M%p')} → {t['book']}({t['type']})@{datetime.fromtimestamp(entry/1000, tz=PHT).strftime('%I:%M%p')} ({diff:.0f}min apart)")
    coins_seen[coin].append((entry, t["book"], t["type"], t.get("pnlUsd", 0)))
