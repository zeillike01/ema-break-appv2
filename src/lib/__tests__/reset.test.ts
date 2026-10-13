import { describe, expect, it } from "vitest";
import { resetBookData } from "../../convex/reset";

class MockQuery {
  private readonly table: string;
  private readonly queriedTables: string[];

  constructor(table: string, queriedTables: string[]) {
    this.table = table;
    this.queriedTables = queriedTables;
  }

  withIndex(_name: string, _range?: unknown) {
    return this;
  }

  async collect() {
    this.queriedTables.push(this.table);
    return [];
  }

  async first() {
    this.queriedTables.push(this.table);
    return null;
  }
}

describe("resetBookData", () => {
  it("does not read the growing signal log unless deletion was requested", async () => {
    const queriedTables: string[] = [];
    const ctx = {
      db: {
        query: (table: string) => new MockQuery(table, queriedTables),
        insert: async () => "archive-id",
        patch: async () => undefined,
        delete: async () => undefined,
      },
    } as unknown as any;

    const result = await (resetBookData as any)._handler(ctx, {
      paper: true,
      live: true,
      paperBook: "layer2",
      includeSignalLog: false,
    });

    expect(result.paper?.archivedTrades).toBe(0);
    expect(queriedTables).not.toContain("strategySignals");
  });
});
