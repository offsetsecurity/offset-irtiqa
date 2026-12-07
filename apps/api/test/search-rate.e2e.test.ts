import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { pool, query } from "../src/db/pool.js";
import { SEARCHES_PER_MINUTE } from "../src/lib/search.js";

/**
 * 0.3.1 release security check, A2-M2: a search on a big list reads every row,
 * and the database answers one request at a time. 25 sessions searching
 * non-stop made another person's list wait 31 s. Each person may now search a
 * limited number of times a minute, whichever list and however many sessions.
 */
const DB = process.env["E2E_DATABASE_URL"];
const maybe = DB ? describe : describe.skip;
const PASSWORD = "correct-horse-battery-staple";

maybe("searches are limited per person", () => {
  let app: FastifyInstance;
  const sessions: Record<string, string>[] = [];

  async function signIn(username: string): Promise<Record<string, string>> {
    const res = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username, password: PASSWORD } });
    expect(res.statusCode, res.body).toBe(200);
    const set = ([res.headers["set-cookie"] ?? []].flat() as string[]).join(";");
    const sid = /offset_sid=([^;]+)/.exec(set)?.[1] ?? "";
    const csrf = /offset_csrf=([^;]+)/.exec(set)?.[1] ?? "";
    return { cookie: `offset_sid=${sid}; offset_csrf=${csrf}`, "x-csrf-token": csrf };
  }

  beforeAll(async () => {
    await migrate();
    for (const t of ["audit_log", "sessions", "users"]) await query(`delete from ${t}`);
    app = await buildApp();
    await app.ready();
    const boot = await app.inject({
      method: "POST", url: "/api/v1/auth/bootstrap",
      payload: { username: "searcher", name: "Sam Searcher", email: "searcher@example.test", password: PASSWORD },
    });
    expect(boot.statusCode).toBe(201);
    const admin = await signIn("searcher");
    const other = await app.inject({
      method: "POST", url: "/api/v1/users", headers: admin,
      payload: { username: "otto", name: "Otto Other", email: "otto@example.test", role: "readonly", password: PASSWORD },
    });
    expect(other.statusCode, other.body).toBe(201);
    sessions.push(admin, await signIn("searcher"), await signIn("otto"));
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await pool.end();
  });

  it("refuses a person's searches past the limit, across lists and sessions, in plain words", async () => {
    const lists = ["risks", "evidence", "assets", "incidents"];
    for (let i = 0; i < SEARCHES_PER_MINUTE; i++) {
      // Alternating two sessions of the same person: the limit is the person's.
      const res = await app.inject({ url: `/api/v1/${lists[i % lists.length]}?limit=10&q=x${i}`, headers: sessions[i % 2]! });
      expect(res.statusCode, `search ${i + 1}`).toBe(200);
    }
    const over = await app.inject({ url: "/api/v1/risks?limit=10&q=one-too-many", headers: sessions[1]! });
    expect(over.statusCode).toBe(429);
    expect((over.json() as { error: string }).error).toMatch(/too many searches/i);
    expect(Number(over.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("counts the Controls and audit-trail searches too, and says when to try again", async () => {
    const admin = sessions[0]!;
    const made = await app.inject({
      method: "POST", url: "/api/v1/users", headers: admin,
      payload: { username: "aud", name: "Ada Auditor", email: "aud@example.test", role: "auditor", password: PASSWORD },
    });
    expect(made.statusCode, made.body).toBe(201);
    const auditor = await signIn("aud");
    for (let i = 0; i < SEARCHES_PER_MINUTE; i++) {
      const url = i % 2 ? `/api/v1/audit?q=x${i}` : `/api/v1/controls?q=x${i}`;
      expect((await app.inject({ url, headers: auditor })).statusCode, url).toBe(200);
    }
    const over = await app.inject({ url: "/api/v1/audit?q=again", headers: auditor });
    expect(over.statusCode).toBe(429);
    const wait = Number(over.headers["retry-after"]);
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(60);
  });

  it("a search box holding only spaces is no search and is not counted", async () => {
    for (let i = 0; i < SEARCHES_PER_MINUTE + 5; i++) {
      expect((await app.inject({ url: "/api/v1/risks?limit=10&q=%20%20%20", headers: sessions[2]! })).statusCode).toBe(200);
    }
    expect((await app.inject({ url: "/api/v1/risks?limit=10&q=still-fine", headers: sessions[2]! })).statusCode).toBe(200);
  });

  it("does not limit someone else, or a list read without a search", async () => {
    expect((await app.inject({ url: "/api/v1/risks?limit=10&q=fine", headers: sessions[2]! })).statusCode).toBe(200);
    expect((await app.inject({ url: "/api/v1/risks?limit=10", headers: sessions[0]! })).statusCode).toBe(200);
    expect((await app.inject({ url: "/api/v1/risks", headers: sessions[0]! })).statusCode).toBe(200);
    expect((await app.inject({ url: "/api/v1/assets?limit=10&criticality=High", headers: sessions[0]! })).statusCode).toBe(200);
  });
});
