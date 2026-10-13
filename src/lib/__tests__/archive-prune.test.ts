import { describe, expect, it } from "vitest";
import { pruneClosedDetails, pruneClosedDetailsPage } from "../../convex/archive";

describe("pruneClosedDetails", () => {
  it("fails instead of reporting success if a non-final page has no cursor", async () => {
    const ctx = {
      runMutation: async () => ({
        scanned: 200,
        deleted: 100,
        remainingClosed: 100,
        continueCursor: null,
        isDone: false,
      }),
    } as unknown as any;

    await expect(
      (pruneClosedDetails as any)._handler(ctx, {
        book: "layer2",
        olderThanDays: 30,
      }),
    ).rejects.toThrow("Prune pagination ended before the closed-trade scan completed");
  });

  it("runs each page in a separate transaction and aggregates the counts", async () => {
    const calls: Array<{ cursor: string | null; cutoff: number }> = [];
    const pages = [
      {
        scanned: 200,
        deleted: 175,
        remainingClosed: 25,
        continueCursor: "cursor-1",
        isDone: false,
      },
      {
        scanned: 40,
        deleted: 40,
        remainingClosed: 0,
        continueCursor: null,
        isDone: true,
      },
    ];
    const ctx = {
      runMutation: async (_reference: unknown, args: { cursor: string | null; cutoff: number }) => {
        calls.push(args);
        return pages.shift()!;
      },
    } as unknown as any;

    const result = await (pruneClosedDetails as any)._handler(ctx, {
      book: "layer2",
      olderThanDays: 30,
    });

    expect(calls).toHaveLength(2);
    expect(calls.map((call) => call.cursor)).toEqual([null, "cursor-1"]);
    expect(calls[0]?.cutoff).toBe(result.cutoff);
    expect(result).toMatchObject({
      book: "layer2",
      scanned: 240,
      deleted: 215,
      remainingClosed: 25,
    });
  });
});

describe("pruneClosedDetailsPage", () => {
  it("deletes only old closed rows and returns cursor info", async () => {
    const deletedIds: string[] = [];
    const rows = [
      { _id: "old", exitTime: 10, entryTime: 1 },
      { _id: "recent", exitTime: 500, entryTime: 1 },
      { _id: "no-exit", entryTime: 5 },
    ];
    const query = {
      withIndex() {
        return this;
      },
      order() {
        return this;
      },
      async paginate() {
        return { page: rows, continueCursor: "next", isDone: false };
      },
    };
    const ctx = {
      db: {
        query: () => query,
        delete: async (id: string) => deletedIds.push(id),
      },
    } as unknown as any;

    const result = await (pruneClosedDetailsPage as any)._handler(ctx, {
      book: "layer2",
      cutoff: 100,
      cursor: null,
    });

    expect(deletedIds).toEqual(["old", "no-exit"]);
    expect(result).toMatchObject({
      scanned: 3,
      deleted: 2,
      remainingClosed: 1,
      continueCursor: "next",
      isDone: false,
    });
  });
});
