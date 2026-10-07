#!/usr/bin/env bun
// LuxAlgo Library MCP client (streamable HTTP, stateless: no session header).
// Thin, dependency-free JSON-RPC wrapper + SSE parsing, shared by the
// inventory and concept fetchers.
const URL = process.env.LUX_MCP_URL ?? "https://mcp.luxalgo.com/mcp";

let nextId = 1;

/** Call an MCP tool and return its raw text payload(s). Retries once after 2s. */
export async function callTool(name: string, args: Record<string, unknown>): Promise<string> {
  const payload = JSON.stringify({
    jsonrpc: "2.0",
    id: nextId++,
    method: "tools/call",
    params: { name, arguments: { context: "Extracting tradeable strategy rules from the trading library for backtesting purposes.", ...args } },
  });
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(URL, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: payload,
        signal: AbortSignal.timeout(60_000),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
      const json = parseSse(text);
      if (json.error) throw new Error(`MCP error ${json.error.code}: ${json.error.message}`);
      const content = json.result?.content;
      if (Array.isArray(content)) {
        const joined = content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
        if (joined) return joined;
      }
      if (json.result?.isError) throw new Error(`tool error: ${JSON.stringify(json.result).slice(0, 200)}`);
      return JSON.stringify(json.result ?? {});
    } catch (e) {
      lastErr = e;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw new Error(String((lastErr as any)?.message ?? lastErr).slice(0, 300));
}

/** The server replies text/event-stream even for JSON: pull the last `data:` line. */
function parseSse(text: string): any {
  const lines = text.split("\n").filter((l) => l.startsWith("data:"));
  if (!lines.length) {
    try { return JSON.parse(text); } catch { throw new Error(`unparseable MCP response: ${text.slice(0, 200)}`); }
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].slice(5).trim();
    if (!raw || raw === "[DONE]") continue;
    try { return JSON.parse(raw); } catch { /* keep looking */ }
  }
  throw new Error(`no parseable SSE data: ${text.slice(0, 200)}`);
}

/** Tolerant JSON reader: some tool payloads are JSON-in-text, some are prose. */
export function tryJson(s: string): any | null {
  try { return JSON.parse(s); } catch { return null; }
}
