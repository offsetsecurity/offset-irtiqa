import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { pool, query } from "../src/db/pool.js";

/**
 * Go-live gate for 0.3.0 (check B10d): no answer from the API said
 * Cache-Control, so a browser or a proxy could keep a copy of the
 * organisation's registers. Every API answer now says no-store.
 */
const DB = process.env["E2E_DATABASE_URL"];
const maybe = DB ? describe : describe.skip;
const PASSWORD = "correct-horse-battery-staple";

maybe("API answers are not stored", () => {
  let app: FastifyInstance;
  let headers: Record<string, string> = {};

  beforeAll(async () => {
    await migrate();
    for (const t of ["audit_log", "sessions", "users"]) await query(`delete from ${t}`);
    app = await buildApp();
    await app.ready();
    const boot = await app.inject({
      method: "POST", url: "/api/v1/auth/bootstrap",
      payload: { username: "keeper", name: "The Keeper", email: "keeper@example.test", password: PASSWORD },
    });
    expect(boot.statusCode).toBe(201);
    const set = ([boot.headers["set-cookie"] ?? []].flat() as string[]).join(";");
    const sid = /offset_sid=([^;]+)/.exec(set)?.[1] ?? "";
    const csrf = /offset_csrf=([^;]+)/.exec(set)?.[1] ?? "";
    headers = { cookie: `offset_sid=${sid}; offset_csrf=${csrf}`, "x-csrf-token": csrf };
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await pool.end();
  });

  it("B10d: a register, a record, a summary, a refusal and an unknown address all say no-store", async () => {
    const created = await app.inject({ method: "POST", url: "/api/v1/risks", headers, payload: { title: "Not kept by the browser", likelihood: 2, impact: 2 } });
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { risk: { id: string } }).risk.id;
    for (const [url, h] of [
      ["/api/v1/risks", headers], [`/api/v1/risks/${id}`, headers], ["/api/v1/controls/summary", headers],
      ["/api/v1/risks", {}], ["/api/v1/nothing-here", headers], ["/api/v1/health", {}],
    ] as const) {
      const res = await app.inject({ url, headers: h });
      expect(res.headers["cache-control"], `${url} (${res.statusCode})`).toBe("no-store");
    }
    expect(created.headers["cache-control"]).toBe("no-store");
  });
});
