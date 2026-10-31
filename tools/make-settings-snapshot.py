import json


def load(path):
    out = []
    try:
        with open(path) as f:
            for line in f:
                line = line.strip()
                if line.startswith("{"):
                    out.append(json.loads(line))
    except FileNotFoundError:
        pass
    return out


def clean(row):
    return {k: v for k, v in row.items() if k not in ("_id", "_creationTime")}


rows = {r["name"]: clean(r) for r in load("/tmp/sc.jsonl")}
defaults = [clean(r) for r in load("/tmp/ld.jsonl")]
account = (load("/tmp/la.jsonl") or [{}])[0]

snapshot = {
    "_purpose": "Portable settings snapshot for a FRESH deployment. Insert these rows; never migrate trades.",
    "_source": "tacit-cow-15.convex.cloud, captured 2026-10-30",
    "_rules": [
        "Port src/lib/layer2-signal.ts verbatim first: resolveConfig merges each stored row over DEFAULT_CONFIG, so absent keys must resolve to identical defaults.",
        "Row names are load-bearing: the paper book reads 'ema-momentum', the live book reads 'live'. A wrong name silently falls back to defaults.",
        "Do NOT seed liveDefaults from the old liveDefaults row (33x / 1% / 7 slots). Those are stale; the operator values live on the liveAccount row.",
        "Start the new liveAccount with enabled=false and enable only after paper parity is verified.",
        "The 'proxy' row is not read by the live or paper engine (only reset.ts and lab scripts reference it). Include it only if those labs are ported.",
    ],
    "strategyConfig": {
        "ema-momentum": rows.get("ema-momentum"),
        "live": rows.get("live"),
        "proxy": rows.get("proxy"),
    },
    "liveDefaults_recommended": {
        "name": "live",
        "leverage": account.get("leverage"),
        "riskPct": account.get("riskPct"),
        "maxOpenPositions": account.get("maxOpenPositions"),
        "updatedAt": 0,
    },
    "liveDefaults_stale_do_not_use": defaults,
    "liveAccount_operator_fields": {
        "name": "live",
        "enabled": False,
        "leverage": account.get("leverage"),
        "riskPct": account.get("riskPct"),
        "maxOpenPositions": account.get("maxOpenPositions"),
        "_note": "balanceUsd is intentionally omitted: the first probe overwrites it from the new exchange account.",
    },
}

with open("SETTINGS_SNAPSHOT.json", "w") as f:
    json.dump(snapshot, f, indent=2)

print("wrote SETTINGS_SNAPSHOT.json")
for name, row in snapshot["strategyConfig"].items():
    print("  config", name, "->", "MISSING" if row is None else f"{len(row)} keys")
print(
    "  operator fields ->",
    snapshot["liveAccount_operator_fields"]["leverage"],
    "x /",
    snapshot["liveAccount_operator_fields"]["riskPct"],
    "% /",
    snapshot["liveAccount_operator_fields"]["maxOpenPositions"],
    "slots",
)
