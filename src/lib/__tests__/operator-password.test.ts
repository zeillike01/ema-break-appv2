import { describe, expect, it } from "vitest";
import {
  hashOperatorPassword,
  newOperatorSalt,
  verifyOperatorPassword,
} from "../operator-password";

const rounds = 500;

describe("operator password hashing", () => {
  it("verifies the same password against the stored digest", () => {
    const salt = newOperatorSalt();
    const record = { salt, hash: hashOperatorPassword("correct horse battery", salt, rounds), rounds };
    expect(verifyOperatorPassword("correct horse battery", record)).toBe(true);
  });

  it("rejects a wrong password", () => {
    const salt = newOperatorSalt();
    const record = { salt, hash: hashOperatorPassword("correct horse battery", salt, rounds), rounds };
    expect(verifyOperatorPassword("correct horse batterY", record)).toBe(false);
  });

  it("salts every digest, even for the same password", () => {
    const first = newOperatorSalt();
    const second = newOperatorSalt();
    expect(first).not.toBe(second);
    expect(hashOperatorPassword("same password", first, rounds)).not.toBe(
      hashOperatorPassword("same password", second, rounds),
    );
  });
});
