import { decodeJwt, SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { hashPassword, verifyPassword } from "./password.js";
import { createTokens } from "./tokens.js";

const SECRET = "test-secret-".repeat(4);
const PASSWORD = "correct horse battery";
const CLAIMS = { userId: "0b0f6c1e-1111-4222-8333-444455556666", tokenVersion: 3 };

describe("passwords", () => {
  it("salts every hash and verifies only the right password", async () => {
    const [a, b] = await Promise.all([hashPassword(PASSWORD), hashPassword(PASSWORD)]);
    expect(a).not.toBe(b);
    expect(a.startsWith("scrypt$32768$8$3$")).toBe(true);
    expect(await verifyPassword(PASSWORD, a)).toBe(true);
    expect(await verifyPassword(`${PASSWORD}!`, a)).toBe(false);
  });

  it("treats composed and decomposed Unicode as the same password", async () => {
    const stored = await hashPassword("caf\u00e9-password");
    expect(await verifyPassword("cafe\u0301-password", stored)).toBe(true);
  });

  it("answers false, not an error, for unreadable stored values", async () => {
    for (const stored of ["", "x", "scrypt$3$8$1$c2FsdA$a2V5", "scrypt$32768$8$3$c2FsdA$"]) {
      expect(await verifyPassword(PASSWORD, stored)).toBe(false);
    }
  });
});

describe("tokens", () => {
  const tokens = createTokens(SECRET);
  const resign = (token: string, secret: string, expires: string | number) =>
    new SignJWT({ ...decodeJwt(token) })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime(expires)
      .sign(new TextEncoder().encode(secret));

  it("round-trips the user id and token version, expiring after 24 hours", async () => {
    const token = await tokens.sign(CLAIMS);
    expect(await tokens.verify(token)).toEqual(CLAIMS);
    const { iat, exp } = decodeJwt(token);
    expect((exp ?? 0) - (iat ?? 0)).toBeGreaterThanOrEqual(86_399);
    expect((exp ?? 0) - (iat ?? 0)).toBeLessThanOrEqual(86_401);
  });

  it("refuses forged, expired, unsigned and garbage tokens", async () => {
    const token = await tokens.sign(CLAIMS);
    const unsigned = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${token.split(".")[1]}.`;
    expect(await tokens.verify(await resign(token, SECRET, "1h"))).toEqual(CLAIMS); // control
    for (const bad of [
      "",
      "garbage",
      unsigned,
      await resign(token, "another-secret-".repeat(3), "1h"),
      await resign(token, SECRET, Math.floor(Date.now() / 1000) - 10),
    ]) {
      expect(await tokens.verify(bad)).toBeNull();
    }
  });

  it("refuses a correctly signed token whose user id is not a UUID", async () => {
    const token = await tokens.sign({ userId: "admin", tokenVersion: 0 });
    expect(await tokens.verify(token)).toBeNull();
  });
});
