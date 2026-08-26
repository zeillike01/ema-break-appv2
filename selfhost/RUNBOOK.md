# Self-Hosted Convex — Mobile Runbook

Everything is prepared. Your part is 3 browser steps + 1 pasted command.
Total time: ~30 minutes (most of it waiting for Oracle signup).

---

## Step 1 — Oracle Cloud account (~10 min, browser)

1. Go to **oracle.com/cloud/free** → "Start for free"
2. Sign up with your email. You'll need a **credit/debit card for verification only — it will not be charged** (Always Free tier is permanent).
3. Pick a **home region close to you** (this is where the bot will live — pick one near you or near Singapore/Japan for low MEXC latency).

## Step 2 — Create the VPS (~5 min, browser)

1. In the Oracle console: **Compute → Instances → Create Instance**
2. Settings:
   - Name: `convex-bot`
   - Image: **Ubuntu 22.04** (or 24.04)
   - Shape: **Ampere A1** — set **2 OCPU / 12 GB RAM** (this is the always-free size)
   - SSH keys: choose **"Generate a key pair"** → download **BOTH** the private key (`*.key`) and public key. Keep the private key file — Termius will import it.
3. Click **Create** and wait for it to show **RUNNING**. Note the **Public IP address**.
4. Still in the console: **Networking → Virtual Cloud Networks → your VCN → Security Lists → Default Security List → Add Ingress Rule**:
   - Source CIDR: `0.0.0.0/0`, Destination port: **80** → Add
   - Repeat for port **443**

## Step 3 — Run the installer (~5 min, one paste)

1. Install **Termius** (free, Play Store / App Store).
2. In Termius: **Hosts → +** → address = the VPS public IP, username = `ubuntu`, and under "Key" import the private key file you downloaded.
3. Connect, then paste this ONE command and press Enter:

```bash
curl -fsSL https://raw.githubusercontent.com/YOUR-REPO/main/selfhost/setup.sh -o setup.sh && sudo bash setup.sh
```

> If the project repo is private, ask me in the chat and I'll give you the script text to paste directly instead.

4. Wait ~3 minutes. It prints three lines at the end:

```
Backend URL : https://x-x-x-x.sslip.io
Dashboard   : https://dash.x-x-x-x.sslip.io
Admin key   : admin-key-here
```

5. **Send those 3 lines to me in the chat.**

## Step 4 — What I do after that (you do nothing)

1. Point the project at your backend and push all our existing functions + crons
2. Wire Convex Auth for self-hosted (it needs a manual env step — known quirk, I handle it)
3. Restore/seed the accounts so all 6 books resume
4. Bump every book back to 1-min cadence — no quota anymore

---

## Costs & caveats (honest list)

| Item | Reality |
|---|---|
| Oracle Always Free | Genuinely permanent free. Card is only for identity verification. |
| Instance reclaim risk | Oracle *can* reclaim **idle** instances. Our bot scans every minute — never idle. |
| Backups | Manual. I'll add a nightly DB-dump cron on the VPS (free, it's your box). |
| Uptime monitoring | Recommended: free UptimeRobot ping on `https://<domain>/version` so you get alerted if the VPS dies. |
| sslip.io domain | Free wildcard DNS. Fine for personal use. If you own a domain, we can swap it in later for a cleaner URL. |
