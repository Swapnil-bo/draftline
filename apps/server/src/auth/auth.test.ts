import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { authResponseSchema } from "@draftline/shared";
import { buildApp } from "../app.js";
import type { DatabaseHandle } from "../db/client.js";
import { freshTestDatabase } from "../db/database.test-helper.js";
import { hashPassword, verifyPassword } from "./password.js";
import { createTokens } from "./tokens.js";

const SECRET = "test-secret-".repeat(4);
const PASSWORD = "correct horse battery";
const verify = vi.fn(verifyPassword);
const logged: string[] = [];

let handle: DatabaseHandle;
let app: FastifyInstance;
beforeAll(async () => {
  handle = await freshTestDatabase();
  app = await buildApp({
    db: handle.db,
    jwtSecret: SECRET,
    passwords: { hash: hashPassword, verify },
    log: (line) => logged.push(line),
  });
});
afterAll(async () => {
  await app?.close();
  await handle?.close();
});

const post = (url: string, payload?: object, token?: string) =>
  app.inject({
    method: "POST",
    url,
    ...(payload ? { payload } : {}),
    ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
  });
const me = (token: string) =>
  app.inject({ method: "GET", url: "/auth/me", headers: { authorization: `Bearer ${token}` } });

async function register(email: string) {
  const response = await post("/auth/register", { email, password: PASSWORD, displayName: "Ada" });
  expect(response.statusCode).toBe(201);
  return authResponseSchema.parse(response.json());
}

describe("register and login", () => {
  it("registers, lowercases the email, and never stores or returns the password", async () => {
    const { user, token } = await register("  Ada@Example.COM ");
    expect(user.email).toBe("ada@example.com");
    const response = await me(token);
    expect(response.json()).toEqual(user);
    const { rows } = await handle.pool.query("select password_hash from users where id = $1", [
      user.id,
    ]);
    expect(rows[0].password_hash).not.toContain(PASSWORD);
  });

  it("lets only one of two simultaneous registrations win", async () => {
    const attempt = () =>
      post("/auth/register", { email: "race@example.com", password: PASSWORD, displayName: "R" });
    const responses = await Promise.all([attempt(), attempt()]);
    expect(responses.map((r) => r.statusCode).sort()).toEqual([201, 409]);
  });

  it("rejects unknown keys, short passwords, NUL characters and bad JSON with 400", async () => {
    const good = { email: "v@example.com", password: PASSWORD, displayName: "V" };
    for (const bad of [
      { ...good, role: "owner" },
      { ...good, password: "short" },
      { ...good, displayName: "a\u0000b" },
    ]) {
      const response = await post("/auth/register", bad);
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe("invalid_request");
    }
    const broken = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: { "content-type": "application/json" },
      payload: "{",
    });
    expect(broken.statusCode).toBe(400);
    expect(broken.json().error.code).toBe("invalid_request");
  });

  it("logs in, and fails identically for a wrong password and an unknown email", async () => {
    await register("login@example.com");
    const ok = await post("/auth/login", { email: "LOGIN@example.com", password: PASSWORD });
    expect(ok.statusCode).toBe(200);

    verify.mockClear();
    const wrong = await post("/auth/login", { email: "login@example.com", password: "nope" });
    const unknown = await post("/auth/login", { email: "who@example.com", password: "nope" });
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json()).toEqual(wrong.json());
    expect(verify).toHaveBeenCalledTimes(2); // the unknown email paid for a hash too
  });
});

describe("sessions", () => {
  it("logout ends every session of that user and nobody else's", async () => {
    const first = await register("out@example.com");
    const other = await register("stay@example.com");
    const second = (
      await post("/auth/login", { email: "out@example.com", password: PASSWORD })
    ).json().token;

    expect((await post("/auth/logout", undefined, first.token)).statusCode).toBe(204);
    expect((await me(first.token)).statusCode).toBe(401);
    expect((await me(second)).statusCode).toBe(401);
    expect((await me(other.token)).statusCode).toBe(200);

    const again = await post("/auth/login", { email: "out@example.com", password: PASSWORD });
    expect((await me(again.json().token)).statusCode).toBe(200);
  });

  it("answers 401 to a missing, malformed or foreign token", async () => {
    const foreign = await createTokens("another-secret-".repeat(3)).sign({
      userId: "0b0f6c1e-1111-4222-8333-444455556666",
      tokenVersion: 0,
    });
    for (const bad of ["", "garbage", foreign]) {
      const response = await me(bad);
      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe("unauthorized");
    }
  });
});

describe("unexpected failures", () => {
  it("answer a plain 500 and keep emails and hashes out of the log", async () => {
    await handle.pool.query("alter table users rename to users_gone");
    try {
      const response = await post("/auth/register", {
        email: "boom@example.com",
        password: PASSWORD,
        displayName: "B",
      });
      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({
        error: { code: "internal", message: "Something went wrong" },
      });
      expect(logged.join("\n")).toContain("users");
      expect(logged.join("\n")).not.toMatch(/boom@example|scrypt\$/);
    } finally {
      await handle.pool.query("alter table users_gone rename to users");
    }
  });
});
