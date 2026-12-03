import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { pool, query } from "../src/db/pool.js";

/**
 * 0.3.1 item 7: a risk register of more than 1,000 risks is searched and
 * filtered by the server, a page at a time, and its summary names the titles
 * held twice, so the screen need not load every risk to say so.
 */
const DB = process.env["E2E_DATABASE_URL"];
const maybe = DB ? describe : describe.skip;
const PASSWORD = "correct-horse-battery-staple";

type Page = { risks: { id: string; title: string; band: string }[]; total: number; all: number };

maybe("risks are searched and filtered by the server", () => {
  let app: FastifyInstance;
  let headers: Record<string, string> = {};
  const get = (url: string) => app.inject({ url, headers });

  beforeAll(async () => {
    await migrate();
    for (const t of ["audit_log", "sessions", "users", "risk_controls", "asset_risks", "risks"]) await query(`delete from ${t}`);
    app = await buildApp();
    await app.ready();
    const boot = await app.inject({
      method: "POST", url: "/api/v1/auth/bootstrap",
      payload: { username: "riskfinder", name: "Rae Risk", email: "risk@example.test", password: PASSWORD },
    });
    expect(boot.statusCode).toBe(201);
    const set = ([boot.headers["set-cookie"] ?? []].flat() as string[]).join(";");
    const sid = /offset_sid=([^;]+)/.exec(set)?.[1] ?? "";
    const csrf = /offset_csrf=([^;]+)/.exec(set)?.[1] ?? "";
    headers = { cookie: `offset_sid=${sid}; offset_csrf=${csrf}`, "x-csrf-token": csrf };
    const add = async (payload: Record<string, unknown>) => {
      const res = await app.inject({ method: "POST", url: "/api/v1/risks", headers, payload });
      expect(res.statusCode, res.body).toBe(201);
    };
    // 6 critical (5 x 5), 10 elevated (3 x 4), 12 acceptable (1 x 2).
    for (let i = 0; i < 6; i++) await add({ title: `Cloud outage ${i}`, likelihood: 5, impact: 5, owner: "Ann Ops", category: "Supplier" });
    for (let i = 0; i < 10; i++) await add({ title: `Laptop theft ${i}`, likelihood: 3, impact: 4, owner: "Lee Desk", status: "Treated" });
    for (let i = 0; i < 12; i++) await add({ title: `Paper jam ${i}`, likelihood: 1, impact: 2, owner: "Pip Print" });
    await add({ title: "Spend 100% of budget", likelihood: 1, impact: 1 });
    await add({ title: "Snake_case risk", likelihood: 1, impact: 1 });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await pool.end();
  });

  it("searches title, category and owner, any case, and counts what matches", async () => {
    const page = (await get("/api/v1/risks?limit=4&q=CLOUD")).json() as Page;
    expect(page.total).toBe(6);
    expect(page.all).toBe(30);
    expect(page.risks).toHaveLength(4);
    expect(((await get("/api/v1/risks?limit=50&q=supplier")).json() as Page).total).toBe(6);
    expect(((await get("/api/v1/risks?limit=50&q=lee%20desk")).json() as Page).total).toBe(10);
  });

  it("treats % and _ as letters", async () => {
    expect(((await get("/api/v1/risks?limit=50&q=%25")).json() as Page).risks.map((r) => r.title)).toEqual(["Spend 100% of budget"]);
    expect(((await get("/api/v1/risks?limit=50&q=_")).json() as Page).risks.map((r) => r.title)).toEqual(["Snake_case risk"]);
  });

  it("filters by band with a page, worked out in the database", async () => {
    const page = (await get("/api/v1/risks?limit=4&band=elevated")).json() as Page;
    expect(page.total).toBe(10);
    expect(page.risks).toHaveLength(4);
    expect(page.risks.every((r) => r.band === "elevated")).toBe(true);
    const both = (await get("/api/v1/risks?limit=50&band=acceptable&q=paper%20jam%201")).json() as Page;
    expect(both.total).toBe(3); // 1, 10, 11
    const status = (await get("/api/v1/risks?limit=50&status=Treated&band=elevated")).json() as Page;
    expect(status.total).toBe(10);
  });

  it("filters by band without a page, the same as before", async () => {
    const whole = (await get("/api/v1/risks?band=critical")).json() as { risks: { band: string }[]; total?: number };
    expect(whole.risks).toHaveLength(6);
    expect(whole.total).toBeUndefined();
  });

  it("the summary names titles held by more than one risk", async () => {
    // A second risk with the same title can only come from before titles were
    // checked; the register refuses one today, so it is written straight in.
    await query(
      `insert into risks (id, seq, title, likelihood, impact) values ($1, 900, ' cloud OUTAGE 0', 2, 2)`,
      [randomUUID()],
    );
    const summary = (await get("/api/v1/risks/summary")).json() as { twins: { title: string; seqs: number[] }[] };
    expect(summary.twins).toHaveLength(1);
    expect(summary.twins[0]!.seqs).toContain(900);
    expect(summary.twins[0]!.seqs).toHaveLength(2);
  });

  it("a search longer than any field is refused plainly", async () => {
    expect((await get(`/api/v1/risks?limit=5&q=${"x".repeat(201)}`)).statusCode).toBe(400);
  });
});
