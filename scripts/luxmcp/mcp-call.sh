#!/usr/bin/env bash
# Minimal MCP (streamable HTTP) client: bash + curl + jq-free JSON-RPC.
# Usage: mcp-call.sh <tool-name> '<json-args>'   |   mcp-call.sh --tools
set -euo pipefail
URL="${LUX_MCP_URL:-https://mcp.luxalgo.com/mcp}"
HDR="/tmp/luxmcp-headers.txt"
BODY="/tmp/luxmcp-body.txt"

init_session() {
  curl -s -D "$HDR" -o "$BODY" -m 30 -X POST "$URL" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"lux-extract","version":"1.0"}}}'
  SID=$(grep -i '^mcp-session-id:' "$HDR" | tr -d '\r' | awk '{print $2}' | head -1)
  export SID
  curl -s -o /dev/null -m 30 -X POST "$URL" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -H "Mcp-Session-Id: $SID" \
    -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
}

rpc() { # $1 = json payload
  curl -s -m 60 -X POST "$URL" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" \
    -H "Mcp-Session-Id: $SID" \
    -d "$1"
}

init_session

if [ "${1:-}" = "--tools" ]; then
  rpc '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
  exit 0
fi

TOOL="$1"; ARGS="${2:-{\}}"
rpc "$(printf '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"%s","arguments":%s}}' "$TOOL" "$ARGS")"
