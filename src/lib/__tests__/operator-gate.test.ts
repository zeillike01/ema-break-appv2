import { afterEach, describe, expect, it, vi } from "vitest";
import {
  operatorEmails,
  requireOperator,
  requireOperatorEmail,
} from "../../convex/users";

type Rows = {
  operatorCredentials?: unknown;
  operatorSessions?: unknown;
};

/** Minimal stand-in for the parts of a Convex ctx the gate reads. */
const ctxWith = (identity: unknown, rows: Rows = {}) =>
  ({
    auth: { getUserIdentity: async () => identity },
    db: {
      query: (table: keyof Rows) => ({
        withIndex: () => ({
          first: async () => rows[table] ?? null,
        }),
      }),
    },
  }) as never;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("operatorEmails", () => {
  it("splits, trims, lowercases and drops empties", () => {
    expect(operatorEmails(" A@X.com , b@y.com,, ")).toEqual(["a@x.com", "b@y.com"]);
  });

  it("is empty when the variable is unset or blank", () => {
    expect(operatorEmails(undefined)).toEqual([]);
    expect(operatorEmails("   ")).toEqual([]);
  });
});

describe("requireOperatorEmail (first factor)", () => {
  it("refuses a signed-out caller", async () => {
    await expect(requireOperatorEmail(ctxWith(null))).rejects.toThrow(/Sign in/);
  });

  it("refuses a guest (anonymous) session — the whole point of the gate", async () => {
    const guest = { subject: "user|anon-1", email: undefined };
    await expect(requireOperatorEmail(ctxWith(guest))).rejects.toThrow(
      /Guest sessions are read-only/,
    );
  });

  it("refuses a verified email that is not on the allowlist", async () => {
    vi.stubEnv("OPERATOR_EMAILS", "owner@example.com");
    const stranger = { subject: "user|2", email: "stranger@example.com" };
    await expect(requireOperatorEmail(ctxWith(stranger))).rejects.toThrow(
      /is not an operator/,
    );
  });

  it("fails closed when the allowlist is unset", async () => {
    vi.stubEnv("OPERATOR_EMAILS", "");
    const owner = { subject: "user|3", email: "owner@example.com" };
    await expect(requireOperatorEmail(ctxWith(owner))).rejects.toThrow(
      /OPERATOR_EMAILS is not set/,
    );
  });

  it("admits an allowlisted email, case-insensitively", async () => {
    vi.stubEnv("OPERATOR_EMAILS", "Owner@Example.com");
    const owner = { subject: "user|4", email: "OWNER@example.com" };
    await expect(requireOperatorEmail(ctxWith(owner))).resolves.toEqual({
      subject: "user|4",
      email: "owner@example.com",
    });
  });
});

describe("requireOperator (email + password session)", () => {
  const owner = { subject: "user|5", email: "owner@example.com" };
  const credential = { salt: "salt", hash: "hash", rounds: 1 };

  it("fails closed before any password has been set", async () => {
    vi.stubEnv("OPERATOR_EMAILS", "owner@example.com");
    await expect(requireOperator(ctxWith(owner, { operatorCredentials: null }))).rejects.toThrow(
      /Operator password is not set/,
    );
  });

  it("requires an unexpired password session", async () => {
    vi.stubEnv("OPERATOR_EMAILS", "owner@example.com");
    await expect(
      requireOperator(ctxWith(owner, { operatorCredentials: credential, operatorSessions: null })),
    ).rejects.toThrow(/Operator password required/);
  });

  it("admits an allowlisted email with a current session", async () => {
    vi.stubEnv("OPERATOR_EMAILS", "owner@example.com");
    const session = {
      email: "owner@example.com",
      expiresAt: Date.now() + 60_000,
    };
    await expect(
      requireOperator(
        ctxWith(owner, { operatorCredentials: credential, operatorSessions: session }),
      ),
    ).resolves.toEqual(owner);
  });

  it("rejects a session issued to a different email", async () => {
    vi.stubEnv("OPERATOR_EMAILS", "owner@example.com, other@example.com");
    const session = {
      email: "other@example.com",
      expiresAt: Date.now() + 60_000,
    };
    await expect(
      requireOperator(
        ctxWith(owner, { operatorCredentials: credential, operatorSessions: session }),
      ),
    ).rejects.toThrow(/Operator password required/);
  });
});
