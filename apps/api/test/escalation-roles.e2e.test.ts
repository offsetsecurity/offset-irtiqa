import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { pool, query } from "../src/db/pool.js";

/**
 * The Escalation settings name the people told when work is overdue, with
 * their email addresses, and the reminder log lists who was written to. Both
 * are for administrators, like the screen that shows them (G21 of the 0.3.0
 * go-live gate: every signed-in role could read them by address).
 */
const DB = process.env["E2E_DATABASE_URL"];
const maybe = DB ? describe : describe.skip;

maybe("escalation settings: administrators only", () => {
  let app: FastifyInstance;
  const sessions: Record<string, string> = {};

  const cookie = (res: { headers: Record<string, unknown> }): string => {
    let s = "", c = "";
    for (const raw of res.headers["set-cookie"] as string[]) {
      const m = /^(offset_sid|offset_csrf)=([^;]+)/.exec(raw);
      if (m?.[1] === "offset_sid") s = m[2]!;
      if (m?.[1] === "offset_csrf") c = m[2]!;
    }
    return `offset_sid=${s}; offset_csrf=${c}|${c}`;
  };
  const as = (who: string) => {
    const [ck, csrf] = sessions[who]!.split("|");
    return { cookie: ck!, "x-csrf-token": csrf! };
  };
  const get = (who: string, url: string) => app.inject({ url, headers: as(who) });

  beforeAll(async () => {
    await migrate();
    for (const t of ["audit_log", "sessions", "users"]) await query(`delete from ${t}`);
    app = await buildApp();
    await app.ready();
    const boot = await app.inject({
      method: "POST", url: "/api/v1/auth/bootstrap",
      payload: { username: "owner", name: "Dana Reyes", email: "owner@example.test", password: "correct-horse-battery-staple" },
    });
    sessions["owner"] = cookie(boot);
    for (const [username, role] of [
      ["aisha", "auditor"], ["carl", "contributor"], ["rita", "readonly"],
    ] as const) {
      const made = await app.inject({
        method: "POST", url: "/api/v1/users", headers: as("owner"),
        payload: { username, name: username, email: `${username}@example.test`, role, password: "a-long-enough-password-1" },
      });
      expect(made.statusCode).toBe(201);
      const res = await app.inject({
        method: "POST", url: "/api/v1/auth/login", payload: { username, password: "a-long-enough-password-1" },
      });
      expect(res.statusCode).toBe(200);
      sessions[username] = cookie(res);
    }
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await pool.end();
  });

  for (const url of ["/api/v1/escalation", "/api/v1/escalation/log?limit=10"]) {
    it(`${url} is open to administrators and to nobody else`, async () => {
      expect((await get("owner", url)).statusCode).toBe(200);
      for (const who of ["aisha", "carl", "rita"]) {
        expect((await get(who, url)).statusCode, who).toBe(403);
      }
      expect((await app.inject({ url })).statusCode).toBe(401);
    });
  }
});
