import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { pool, query } from "../src/db/pool.js";

/**
 * 0.3.1 item 7: a register of more than 1,000 rows is searched, filtered and
 * counted by the server, a page at a time. Search and filters are optional:
 * without them the list is the same as before.
 */
const DB = process.env["E2E_DATABASE_URL"];
const maybe = DB ? describe : describe.skip;
const PASSWORD = "correct-horse-battery-staple";

type Page = { assets: { id: string; name: string; criticality: string }[]; total: number; all: number; counts: Record<string, Record<string, number>> };

maybe("registers are searched and filtered by the server", () => {
  let app: FastifyInstance;
  let headers: Record<string, string> = {};
  const get = (url: string) => app.inject({ url, headers });

  beforeAll(async () => {
    await migrate();
    for (const t of ["audit_log", "sessions", "users", "asset_risks", "asset_controls", "assets", "vendors"]) await query(`delete from ${t}`);
    app = await buildApp();
    await app.ready();
    const boot = await app.inject({
      method: "POST", url: "/api/v1/auth/bootstrap",
      payload: { username: "finder", name: "Fin Finder", email: "finder@example.test", password: PASSWORD },
    });
    expect(boot.statusCode).toBe(201);
    const set = ([boot.headers["set-cookie"] ?? []].flat() as string[]).join(";");
    const sid = /offset_sid=([^;]+)/.exec(set)?.[1] ?? "";
    const csrf = /offset_csrf=([^;]+)/.exec(set)?.[1] ?? "";
    headers = { cookie: `offset_sid=${sid}; offset_csrf=${csrf}`, "x-csrf-token": csrf };
    const add = async (url: string, payload: Record<string, unknown>) => {
      const res = await app.inject({ method: "POST", url, headers, payload });
      expect(res.statusCode, res.body).toBe(201);
    };
    for (let i = 0; i < 20; i++) await add("/api/v1/assets", { name: `Alpha server ${i}`, owner: "Ann Alpha", criticality: i < 5 ? "High" : "Low" });
    for (let i = 0; i < 8; i++) await add("/api/v1/assets", { name: `Beta laptop ${i}`, owner: "Ben Beta", criticality: "Medium", location: "Room 4" });
    await add("/api/v1/assets", { name: "Half 50% done", owner: "Pat Percent" });
    await add("/api/v1/assets", { name: "Under_score box", owner: "Uma Under" });
    await add("/api/v1/vendors", { name: "Cloud Gamma", owner: "Gil Gamma" });
    await add("/api/v1/vendors", { name: "Print Delta", owner: "Dee Delta" });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await pool.end();
  });

  it("searches the register's text, any case, and counts only what matches", async () => {
    const page = (await get("/api/v1/assets?limit=5&q=BETA")).json() as Page;
    expect(page.total).toBe(8);
    expect(page.all).toBe(30);
    expect(page.assets).toHaveLength(5);
    expect(page.assets.every((a) => a.name.startsWith("Beta"))).toBe(true);
    // The owner and the location are searched too, as on the screen.
    expect(((await get("/api/v1/assets?limit=50&q=ann%20alpha")).json() as Page).total).toBe(20);
    expect(((await get("/api/v1/assets?limit=50&q=room%204")).json() as Page).total).toBe(8);
  });

  it("treats % and _ in the search as letters, not wildcards", async () => {
    const pct = (await get("/api/v1/assets?limit=50&q=%25")).json() as Page;
    expect(pct.assets.map((a) => a.name)).toEqual(["Half 50% done"]);
    const under = (await get("/api/v1/assets?limit=50&q=_")).json() as Page;
    expect(under.assets.map((a) => a.name)).toEqual(["Under_score box"]);
  });

  it("filters on the register's own filter columns, with search, and pages the result", async () => {
    const high = (await get("/api/v1/assets?limit=3&criticality=High")).json() as Page;
    expect(high.total).toBe(5);
    expect(high.assets).toHaveLength(3);
    expect(high.assets.every((a) => a.criticality === "High")).toBe(true);
    const both = (await get("/api/v1/assets?limit=50&criticality=Low&q=server%201")).json() as Page;
    // Low servers are 5 to 19; "server 1" matches 10 to 19.
    expect(both.total).toBe(10);
    const seen: string[] = [];
    for (let offset = 0; offset < 5; offset += 2) {
      seen.push(...((await get(`/api/v1/assets?limit=2&offset=${offset}&criticality=High`)).json() as Page).assets.map((a) => a.id));
    }
    expect(new Set(seen).size).toBe(5);
  });

  it("counts every value of each filter column over the whole register", async () => {
    const page = (await get("/api/v1/assets?limit=1&q=beta")).json() as Page;
    expect(page.counts["criticality"]).toEqual({ High: 5, Low: 15, Medium: 10 });
    expect(Object.values(page.counts["classification"] ?? {}).reduce((a, b) => a + b, 0)).toBe(30);
  });

  it("ignores a query value that is not one of the register's filters", async () => {
    const res = await get("/api/v1/assets?limit=50&owner=Ben%20Beta&nosuch=1");
    expect(res.statusCode).toBe(200);
    expect((res.json() as Page).total).toBe(30);
  });

  it("works on the other registers too", async () => {
    const res = (await get("/api/v1/vendors?limit=10&q=gamma")).json() as { vendors: { name: string }[]; total: number };
    expect(res.vendors.map((v) => v.name)).toEqual(["Cloud Gamma"]);
    expect(res.total).toBe(1);
  });

  it("every register's search and filter columns exist", async () => {
    const filtersOf: Record<string, string[]> = {
      assets: ["criticality", "classification"], policies: ["status"], tasks: ["status", "priority", "kind"],
      incidents: ["severity", "status"], findings: ["status", "type"], vendors: ["criticality", "status"],
      training: ["result"], objectives: ["status"], communications: [], parties: ["kind"], reviews: ["kind", "status"],
    };
    for (const [path, filters] of Object.entries(filtersOf)) {
      const res = await get(`/api/v1/${path}?limit=1&q=x${filters.map((f) => `&${f}=x`).join("")}`);
      expect(res.statusCode, `${path}: ${res.body}`).toBe(200);
      expect(Object.keys((res.json() as { counts: object }).counts).sort(), path).toEqual([...filters].sort());
    }
  });

  it("the whole list, asked for without a page, is the same as before", async () => {
    const whole = (await get("/api/v1/assets")).json() as Record<string, unknown>;
    expect((whole["assets"] as unknown[]).length).toBe(30);
    expect(whole["total"]).toBeUndefined();
    expect(whole["counts"]).toBeUndefined();
  });

  it("a search longer than any field is refused plainly", async () => {
    expect((await get(`/api/v1/assets?limit=5&q=${"x".repeat(201)}`)).statusCode).toBe(400);
  });
});
