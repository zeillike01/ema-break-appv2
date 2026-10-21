import { afterEach, describe, expect, it, vi } from "vitest";
import { createPacer } from "../mexc/rate-gate";

/**
 * The pacer is the only thing standing between a 40-pair tick and MEXC's
 * aggregate burst limit (measured 2026-10-21: 40 klines at 6-way concurrency
 * → 14 refusals; the same 40 spaced to ~11/s → 0). These tests pin the two
 * properties that make that true: a hard in-flight ceiling and dispatch
 * spacing, plus the guarantee that a throwing request cannot leak a slot.
 */
describe("createPacer", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it("never exceeds the in-flight ceiling and spaces dispatches", async () => {
    const GAP = 20;
    const pacer = createPacer(2, GAP);
    let inflight = 0;
    let maxInflight = 0;
    const at: number[] = [];

    globalThis.fetch = (async () => {
      inflight++;
      maxInflight = Math.max(maxInflight, inflight);
      at.push(Date.now());
      await new Promise((r) => setTimeout(r, 5));
      inflight--;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const t0 = Date.now();
    await Promise.all(Array.from({ length: 8 }, (_, i) => pacer.fetch(`https://example.test/${i}`)));
    const wall = Date.now() - t0;

    expect(maxInflight).toBeLessThanOrEqual(2);
    expect(pacer.dispatched).toBe(8);
    // 8 dispatches at 20ms spacing can finish no earlier than 7 gaps.
    expect(wall).toBeGreaterThanOrEqual(GAP * 7 * 0.8);
    const sorted = [...at].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i++) {
      expect(sorted[i] - sorted[i - 1]).toBeGreaterThanOrEqual(GAP * 0.8);
    }
  });

  it("releases the slot when a request throws, so the gate cannot deadlock", async () => {
    const pacer = createPacer(1, 1);
    globalThis.fetch = (async (url: string) => {
      if (String(url).includes("boom")) throw new Error("network down");
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    await expect(pacer.fetch("https://example.test/boom")).rejects.toThrow("network down");
    const ok = await pacer.fetch("https://example.test/ok");
    expect(ok.status).toBe(200);
    expect(pacer.dispatched).toBe(2);
  });
});
