import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { pool, query } from "../src/db/pool.js";

/**
 * 0.3.1 item 7: the pick-lists that link a record to a risk need its number,
 * title and category, not the whole register with its descriptions, scores and
 * links (2.2 MB at 5,000 risks, read on every change of screen).
 */
const DB = process.env["E2E_DATABASE_URL"];
const maybe = DB ? describe : describe.skip;
const PASSWORD = "correct-horse-battery-staple";

maybe("risks for a pick-list", () => {
  let app: FastifyInstance;
  let headers: Record<string, string> = {};

  beforeAll(async () => {
    await migrate();
    for (const t of ["audit_log", "sessions", "users", "risk_controls", "asset_risks", "risks"]) await query(`delete from ${t}`);
    app = await buildApp();
    await app.ready();
    const boot = await app.inject({
      method: "POST", url: "/api/v1/auth/bootstrap",
      payload: { username: "picker", name: "Pia Picker", email: "picker@example.test", password: PASSWORD },
    });
    expect(boot.statusCode).toBe(201);
    const set = ([boot.headers["set-cookie"] ?? []].flat() as string[]).join(";");
    const sid = /offset_sid=([^;]+)/.exec(set)?.[1] ?? "";
    const csrf = /offset_csrf=([^;]+)/.exec(set)?.[1] ?? "";
    headers = { cookie: `offset_sid=${sid}; offset_csrf=${csrf}`, "x-csrf-token": csrf };
    for (let i = 0; i < 12; i++) {
      const res = await app.inject({
        method: "POST", url: "/api/v1/risks", headers,
        payload: { title: `Pick risk ${i}`, description: "long words ".repeat(50), category: "Supplier", likelihood: 1 + (i % 5), impact: 3 },
      });
      expect(res.statusCode, res.body).toBe(201);
    }
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await pool.end();
  });

  it("holds every risk, in the register's order, with only what a pick-list shows", async () => {
    const whole = (await app.inject({ url: "/api/v1/risks", headers })).json() as { risks: Record<string, unknown>[] };
    const res = await app.inject({ url: "/api/v1/risks/options", headers });
    expect(res.statusCode, res.body).toBe(200);
    const { risks } = res.json() as { risks: Record<string, unknown>[] };
    expect(risks).toEqual(whole.risks.map((r) => ({ id: r["id"], seq: r["seq"], title: r["title"], category: r["category"] })));
  });

  it("is refused to someone signed out", async () => {
    expect((await app.inject({ url: "/api/v1/risks/options" })).statusCode).toBe(401);
  });
});
