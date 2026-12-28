import { describe, expect, it } from "vitest";
import { createShareLinkRequestSchema, loginRequestSchema, registerRequestSchema } from "./api.js";
import { SUBPROTOCOL, parseSocketProtocols, socketProtocols } from "./auth-protocol.js";
import { can, roleSchema, strongestRole } from "./roles.js";
import type { Permission, Role } from "./roles.js";

describe("roles", () => {
  it("grants exactly this and nothing more", () => {
    const permissions: Permission[] = ["read", "comment", "edit", "manage"];
    const table = Object.fromEntries(
      roleSchema.options.map((role) => [role, permissions.filter((p) => can(role, p))]),
    );
    expect(table).toEqual({
      owner: ["read", "comment", "edit", "manage"],
      editor: ["read", "comment", "edit"],
      commenter: ["read", "comment"],
      viewer: ["read"],
    });
  });

  it("picks the stronger of two ways in", () => {
    const cases: [Role | null, Role | null, Role | null][] = [
      ["viewer", "editor", "editor"],
      ["owner", "viewer", "owner"],
      [null, "commenter", "commenter"],
      ["viewer", null, "viewer"],
      [null, null, null],
    ];
    for (const [a, b, expected] of cases) expect(strongestRole(a, b)).toBe(expected);
  });
});

describe("socket credentials", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln-_w";

  it("round-trips a bearer token and a share token", () => {
    for (const credential of [
      { kind: "bearer" as const, token: jwt },
      { kind: "share" as const, token: "Zm9vYmFy_-123" },
    ]) {
      expect(parseSocketProtocols(socketProtocols(credential).join(", "))).toEqual(credential);
    }
  });

  it("refuses a missing protocol, no credential, two credentials and junk", () => {
    const refused = [
      undefined,
      "",
      `bearer.${jwt}`,
      SUBPROTOCOL,
      `${SUBPROTOCOL}, bearer.${jwt}, share.abc`,
      `${SUBPROTOCOL}, bearer.`,
      `${SUBPROTOCOL}, bearer.a b`,
      `${SUBPROTOCOL}, bearer.a..b`,
      `${SUBPROTOCOL}, share.${"a".repeat(5000)}`,
    ];
    for (const header of refused) expect(parseSocketProtocols(header)).toBeNull();
  });
});

describe("request schemas", () => {
  const valid = { email: "a@b.co", password: "long enough", displayName: "Swapnil" };

  it("normalises the email so one person cannot register twice by changing case", () => {
    expect(registerRequestSchema.parse({ ...valid, email: "  Me@Example.COM " }).email).toBe(
      "me@example.com",
    );
  });

  it("rejects unknown keys, so nobody can smuggle in a role", () => {
    expect(registerRequestSchema.safeParse({ ...valid, role: "owner" }).success).toBe(false);
  });

  it("bounds password length in both directions", () => {
    for (const password of ["short", "x".repeat(201)]) {
      expect(registerRequestSchema.safeParse({ ...valid, password }).success).toBe(false);
    }
    const tooLong = { email: "a@b.co", password: "x".repeat(201) };
    expect(loginRequestSchema.safeParse(tooLong).success).toBe(false);
  });

  it("never lets a share link grant ownership, or last more than 30 days", () => {
    expect(createShareLinkRequestSchema.safeParse({ role: "editor" }).success).toBe(true);
    expect(createShareLinkRequestSchema.safeParse({ role: "owner" }).success).toBe(false);
    expect(
      createShareLinkRequestSchema.safeParse({ role: "viewer", expiresInHours: 721 }).success,
    ).toBe(false);
  });
});
