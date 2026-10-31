/**
 * OPERATOR PASSWORD HASH (2026-10-31).
 *
 * The operator gate already requires an allowlisted email; this adds the
 * second factor the owner asked for. The password is NEVER stored in source or
 * returned to the client: only a random salt and an iterated SHA-256 digest
 * live in the Convex `operatorCredentials` row.
 *
 * The iteration count is deliberately modest for a single-operator dashboard:
 * the password is checked at most a handful of times per day, and a Convex
 * mutation must finish inside its execution budget. The real protection is the
 * allowlisted email plus the attempt lockout in `convex/users.ts`.
 */
import { sha256 } from "@oslojs/crypto/sha2";

export const OPERATOR_PASSWORD_MIN_LENGTH = 12;
export const OPERATOR_PASSWORD_MAX_LENGTH = 200;

/** Matches the stored `rounds` value; changing it invalidates old hashes. */
export const OPERATOR_PASSWORD_ROUNDS = 20_000;

export interface OperatorPasswordRecord {
  salt: string;
  hash: string;
  rounds: number;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A fresh 16-byte salt, hex encoded. */
export function newOperatorSalt(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}

/**
 * Derive the stored digest. The salt is part of every round so two operators
 * with the same password (or the same operator after a reset) never share a
 * digest.
 */
export function hashOperatorPassword(
  password: string,
  salt: string,
  rounds: number = OPERATOR_PASSWORD_ROUNDS,
): string {
  let digest: Uint8Array = new TextEncoder().encode(`${salt}:${password}`);
  const iterations = Math.max(1, Math.floor(rounds));
  for (let i = 0; i < iterations; i++) digest = sha256(digest);
  return toHex(digest);
}

/** Constant-time-ish comparison: no early return on the first differing byte. */
function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function verifyOperatorPassword(
  password: string,
  record: OperatorPasswordRecord,
): boolean {
  return sameHex(hashOperatorPassword(password, record.salt, record.rounds), record.hash);
}
