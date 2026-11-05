import { afterEach, describe, expect, it, vi } from "vitest";
import {
  operatorEmails,
  requireOperator,
  requireOperatorEmail,
} from "../../convex/users";

/** Minimal stand-in for the parts of a Convex ctx the gate reads. */
const ctxWith = (identity: unknown, dbUser: unknown = null) =>
  ({
    auth: { getUserIdentity: async () => identity },
    db: { get: async () => dbUser },
  }) as never;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("operatorEmails", () => {
  it("splits, trims, lowercases and drops empties", () => {
    expect(operatorEmails(" A@X.com , b@y.com,, ")).toEqual([
      "a@x.com",
      "b@y.com",
    ]);
  });

  it("is empty when the variable is unset or blank", () => {
    expect(operatorEmails(undefined)).toEqual([]);
    expect(operatorEmails("   ")).toEqual([]);
  });
});

describe("requireOperatorEmail", () => {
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

  it("resolves the email from the user record when the session JWT has none", async () => {
    vi.stubEnv("OPERATOR_EMAILS", "owner@example.com");
    const passwordSession = { subject: "user|6", email: undefined };
    await expect(
      requireOperatorEmail(
        ctxWith(passwordSession, { email: "owner@example.com" }),
      ),
    ).resolves.toEqual({ subject: "user|6", email: "owner@example.com" });
  });
});

describe("requireOperator", () => {
  it("admits the password-authenticated allowlisted identity", async () => {
    vi.stubEnv("OPERATOR_EMAILS", "owner@example.com");
    const owner = { subject: "user|5", email: "owner@example.com" };
    await expect(requireOperator(ctxWith(owner))).resolves.toEqual(owner);
  });

  it("keeps guest sessions read-only", async () => {
    const guest = { subject: "user|anon-2", email: undefined };
    await expect(requireOperator(ctxWith(guest))).rejects.toThrow(
      /Guest sessions are read-only/,
    );
  });
});
