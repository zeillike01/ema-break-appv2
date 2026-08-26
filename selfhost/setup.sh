#!/usr/bin/env bash
# ONE-SHOT Convex self-host installer for a fresh Ubuntu VPS (Oracle Cloud etc.).
# Fully self-contained: writes its own compose + Caddyfile.
# Usage:  bash setup.sh
# Run as root (or with sudo). Safe to re-run.
set -euo pipefail

# ── 1. Docker ──
if ! command -v docker >/dev/null; then
  curl -fsSL https://get.docker.com | sh
fi

# ── 2. Open firewall ports (Oracle Ubuntu images ship with locked-down iptables) ──
iptables -C INPUT -p tcp --dport 80 -j ACCEPT 2>/dev/null || iptables -I INPUT -p tcp --dport 80 -j ACCEPT
iptables -C INPUT -p tcp --dport 443 -j ACCEPT 2>/dev/null || iptables -I INPUT -p tcp --dport 443 -j ACCEPT
# Persist across reboots if netfilter-persistent exists
command -v netfilter-persistent >/dev/null && netfilter-persistent save || true

# ── 3. Config ──
mkdir -p /opt/convex && cd /opt/convex

IP=$(curl -fsSL https://api.ipify.org)
DOMAIN="${DOMAIN:-$(echo "$IP" | tr '.' '-').sslip.io}"
if [ ! -f .env ]; then
  SECRET=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
  cat > .env <<EOF
DOMAIN=${DOMAIN}
INSTANCE_NAME=trading-bot
INSTANCE_SECRET=${SECRET}
EOF
fi

cat > docker-compose.yml <<'EOF'
services:
  backend:
    image: ghcr.io/get-convex/convex-backend:latest
    stop_grace_period: 10s
    stop_signal: SIGINT
    restart: unless-stopped
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
    expose:
      - "3210"
      - "3211"
    volumes:
      - data:/convex/data
    environment:
      - INSTANCE_NAME=${INSTANCE_NAME}
      - INSTANCE_SECRET=${INSTANCE_SECRET}
      - CONVEX_CLOUD_ORIGIN=https://${DOMAIN}
      - CONVEX_SITE_ORIGIN=https://${DOMAIN}/site
      - DO_NOT_REQUIRE_SSL=1
      - DISABLE_BEACON=1
      - RUST_LOG=info
    healthcheck:
      test: curl -f http://localhost:3210/version
      interval: 5s
      start_period: 10s

  dashboard:
    image: ghcr.io/get-convex/convex-dashboard:latest
    stop_grace_period: 10s
    stop_signal: SIGINT
    restart: unless-stopped
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
    expose:
      - "6791"
    environment:
      - NEXT_PUBLIC_DEPLOYMENT_URL=https://${DOMAIN}
    depends_on:
      backend:
        condition: service_healthy

  caddy:
    image: caddy:2-alpine
    restart: unless-stopped
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
    depends_on:
      backend:
        condition: service_healthy

volumes:
  data:
  caddy_data:
EOF

cat > Caddyfile <<'EOF'
{$DOMAIN} {
	handle /site/* {
		uri strip_prefix /site
		reverse_proxy backend:3211
	}
	handle * {
		reverse_proxy backend:3210
	}
}

dash.{$DOMAIN} {
	reverse_proxy dashboard:6791
}
EOF

# ── 4. Start ──
docker compose up -d
echo "Waiting for backend health..."
for i in $(seq 1 30); do
  docker compose exec -T backend curl -sf http://localhost:3210/version >/dev/null 2>&1 && break
  sleep 2
done

# ── 5. Admin key ──
KEY=$(docker compose exec -T backend ./generate_admin_key.sh | tail -1)

echo ""
echo "════════════════════════════════════════════════"
echo " CONVEX SELF-HOST IS UP"
echo "════════════════════════════════════════════════"
echo " Backend URL : https://${DOMAIN}"
echo " Dashboard   : https://dash.${DOMAIN}"
echo " Admin key   : ${KEY}"
echo ""
echo " Copy these 3 lines and send them back in the chat."
echo "════════════════════════════════════════════════"
