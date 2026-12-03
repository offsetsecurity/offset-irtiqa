import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { pool, query } from "../src/db/pool.js";

/**
 * 0.3.1 item 7: an evidence list of more than 1,000 items is searched and
 * filtered by age (freshness) by the server, a page at a time.
 */
const DB = process.env["E2E_DATABASE_URL"];
const maybe = DB ? describe : describe.skip;
const PASSWORD = "correct-horse-battery-staple";

type Page = { evidence: { id: string; name: string; freshness: string }[]; total: number; all: number };

const daysAgo = (n: number): string => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

maybe("evidence is searched and filtered by the server", () => {
  let app: FastifyInstance;
  let headers: Record<string, string> = {};
  const get = (url: string) => app.inject({ url, headers });

  beforeAll(async () => {
    await migrate();
    for (const t of ["audit_log", "sessions", "users", "evidence_controls", "evidence"]) await query(`delete from ${t}`);
    app = await buildApp();
    await app.ready();
    const boot = await app.inject({
      method: "POST", url: "/api/v1/auth/bootstrap",
      payload: { username: "evfinder", name: "Eve Evidence", email: "ev@example.test", password: PASSWORD },
    });
    expect(boot.statusCode).toBe(201);
    const set = ([boot.headers["set-cookie"] ?? []].flat() as string[]).join(";");
    const sid = /offset_sid=([^;]+)/.exec(set)?.[1] ?? "";
    const csrf = /offset_csrf=([^;]+)/.exec(set)?.[1] ?? "";
    headers = { cookie: `offset_sid=${sid}; offset_csrf=${csrf}`, "x-csrf-token": csrf };
    const add = async (payload: Record<string, unknown>) => {
      const res = await app.inject({ method: "POST", url: "/api/v1/evidence", headers, payload });
      expect(res.statusCode, res.body).toBe(201);
    };
    for (let i = 0; i < 7; i++) await add({ name: `Firewall export ${i}`, type: "Screenshot", owner: "Fay Wall", collectedDate: daysAgo(3) });
    for (let i = 0; i < 9; i++) await add({ name: `Access review ${i}`, type: "Report", owner: "Abe Access", collectedDate: daysAgo(200) });
    for (let i = 0; i < 4; i++) await add({ name: `Policy sign-off ${i}`, owner: "Pia Policy" });
    await add({ name: "Uptime 99% month", collectedDate: daysAgo(3) });
    await add({ name: "Log_export file", collectedDate: daysAgo(3) });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await pool.end();
  });

  it("searches name, type and owner, any case, and counts what matches", async () => {
    const page = (await get("/api/v1/evidence?limit=3&q=FIREWALL")).json() as Page;
    expect(page.total).toBe(7);
    expect(page.all).toBe(22);
    expect(page.evidence).toHaveLength(3);
    expect(((await get("/api/v1/evidence?limit=50&q=report")).json() as Page).total).toBe(9);
    expect(((await get("/api/v1/evidence?limit=50&q=pia%20policy")).json() as Page).total).toBe(4);
  });

  it("treats % and _ as letters", async () => {
    expect(((await get("/api/v1/evidence?limit=50&q=%25")).json() as Page).evidence.map((e) => e.name)).toEqual(["Uptime 99% month"]);
    expect(((await get("/api/v1/evidence?limit=50&q=_")).json() as Page).evidence.map((e) => e.name)).toEqual(["Log_export file"]);
  });

  it("filters by age with a page, worked out in the database", async () => {
    const stale = (await get("/api/v1/evidence?limit=4&freshness=stale")).json() as Page;
    expect(stale.total).toBe(9);
    expect(stale.evidence).toHaveLength(4);
    expect(stale.evidence.every((e) => e.freshness === "stale")).toBe(true);
    expect(((await get("/api/v1/evidence?limit=50&freshness=unknown")).json() as Page).total).toBe(4);
    expect(((await get("/api/v1/evidence?limit=50&freshness=fresh&q=firewall%20export%201")).json() as Page).total).toBe(1);
  });

  it("filters by age without a page, the same as before", async () => {
    const whole = (await get("/api/v1/evidence?freshness=fresh")).json() as { evidence: unknown[]; total?: number };
    expect(whole.evidence).toHaveLength(9);
    expect(whole.total).toBeUndefined();
  });

  it("a search longer than any field is refused plainly", async () => {
    expect((await get(`/api/v1/evidence?limit=5&q=${"x".repeat(201)}`)).statusCode).toBe(400);
  });
});
