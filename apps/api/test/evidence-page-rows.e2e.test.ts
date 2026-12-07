import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { seedIfEmpty } from "../src/db/seed.js";
import { pool, query } from "../src/db/pool.js";

/**
 * One page of a long evidence list holds the same rows, in the same order, as
 * the whole list. (This file also timed a page against the whole list. Nearly
 * all of that cost was today's date worked out for every item, which
 * evidence-age-once.test.ts now counts; with that gone the timing could not
 * tell the paging from its absence, so it was taken out.)
 */
const DB = process.env["E2E_DATABASE_URL"];
const maybe = DB ? describe : describe.skip;
const N = 4000;

maybe("evidence: a page of a long list", () => {
  let app: FastifyInstance;
  let headers: Record<string, string> = {};
  const get = (url: string) => app.inject({ url, headers });

  beforeAll(async () => {
    await migrate();
    await seedIfEmpty();
    for (const t of ["audit_log", "sessions", "users", "evidence_controls", "evidence"]) await query(`delete from ${t}`);
    app = await buildApp();
    await app.ready();
    const boot = await app.inject({
      method: "POST", url: "/api/v1/auth/bootstrap",
      payload: { username: "pager", name: "Pat Pager", email: "pager@example.test", password: "correct-horse-battery-staple" },
    });
    const set = ([boot.headers["set-cookie"] ?? []].flat() as string[]).join(";");
    const sid = /offset_sid=([^;]+)/.exec(set)?.[1] ?? "";
    const csrf = /offset_csrf=([^;]+)/.exec(set)?.[1] ?? "";
    headers = { cookie: `offset_sid=${sid}; offset_csrf=${csrf}`, "x-csrf-token": csrf };

    const { rows } = await query<{ id: string }>("select id from controls order by id limit 5");
    expect(rows.length).toBeGreaterThan(0);
    await query(
      `insert into evidence (id, name, owner, collected_date)
       with recursive n(i) as (select 1 union all select i + 1 from n where i < ${N})
       select printf('ev-%05d', i), printf('Evidence %05d', i), 'Evidence Owner',
              date('now', printf('-%d days', i % 200)) from n`,
    );
    for (const c of rows) {
      await query(
        "insert into evidence_controls (evidence_id, control_id) select id, $1 from evidence",
        [c.id],
      );
    }
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await pool.end();
  });

  it("the page holds the same rows, in the same order, as the whole list", async () => {
    const whole = (await get("/api/v1/evidence")).json() as { evidence: Record<string, unknown>[] };
    const page = (await get("/api/v1/evidence?limit=10&offset=2000")).json() as { evidence: Record<string, unknown>[]; total: number };
    expect(page.total).toBe(N);
    expect(page.evidence).toEqual(whole.evidence.slice(2000, 2010));
  });
});
