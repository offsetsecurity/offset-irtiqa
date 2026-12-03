import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { seedIfEmpty } from "../src/db/seed.js";
import { pool, query } from "../src/db/pool.js";

/**
 * One page of the evidence list costs one page, not the whole list (0.3.0
 * go-live load run: every item's freshness and links were worked out before
 * the sort, so a page of 10 cost 0.4 s at 2,000 items, as much as the list).
 *
 * Timed against the whole list on the same machine in the same run, so a slow
 * machine slows both: a page must take under a tenth as long.
 */
const DB = process.env["E2E_DATABASE_URL"];
const maybe = DB ? describe : describe.skip;
const N = 4000;

maybe("evidence: a page costs a page", () => {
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

  const time = async (url: string): Promise<number> => {
    let best = Infinity;
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const res = await get(url);
      expect(res.statusCode).toBe(200);
      best = Math.min(best, performance.now() - t0);
    }
    return best;
  };

  it("a page of 10 takes under a tenth of the time of the whole list", async () => {
    const whole = await time("/api/v1/evidence");
    const page = await time("/api/v1/evidence?limit=10&offset=2000");
    // eslint-disable-next-line no-console
    console.log(`evidence ${N}: whole list ${whole.toFixed(0)} ms, one page ${page.toFixed(0)} ms`);
    expect(page).toBeLessThan(whole / 10);
  }, 120_000);

  it("the page holds the same rows, in the same order, as the whole list", async () => {
    const whole = (await get("/api/v1/evidence")).json() as { evidence: Record<string, unknown>[] };
    const page = (await get("/api/v1/evidence?limit=10&offset=2000")).json() as { evidence: Record<string, unknown>[]; total: number };
    expect(page.total).toBe(N);
    expect(page.evidence).toEqual(whole.evidence.slice(2000, 2010));
  });
});
