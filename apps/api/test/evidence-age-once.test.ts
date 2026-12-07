import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { ageDaysSql, freshnessSql, staleSql } from "../src/lib/time.js";

/**
 * today() is a JavaScript function that formats a date in the organisation's
 * time zone. Called for every row, it made the evidence summary take 1.6 s at
 * 5,000 items, with nobody else answered meanwhile (review of 0.3.1 item 7).
 * It is the same date for the whole query, so it is worked out once.
 */
describe("evidence age", () => {
  for (const [name, sql] of [["age", ageDaysSql("d")], ["freshness", freshnessSql("d")], ["stale", staleSql("d")]] as const) {
    it(`works out today once per use in the query, not once per row: ${name}`, () => {
      const db = new Database(":memory:");
      let calls = 0;
      db.function("today", () => { calls++; return "2026-12-07"; });
      db.exec("create table e (d text)");
      const add = db.prepare("insert into e values (?)");
      for (let i = 0; i < 500; i++) add.run(["2026-12-01", "2026-10-25", "2026-09-20", "2026-01-01", null][i % 5]);
      db.prepare(`select ${sql} as v, count(*) as n from e group by v`).all();
      expect(calls).toBeGreaterThan(0);
      expect(calls).toBeLessThanOrEqual(12);
      db.close();
    });
  }

  it("gives each age the same name as before, on both sides of each limit", () => {
    const db = new Database(":memory:");
    db.function("today", () => "2026-12-07");
    const of = (d: string | null): unknown => (db.prepare(`select ${freshnessSql("d")} as f, ${staleSql("d")} as s from (select ? as d)`).get(d));
    expect(of("2026-11-07")).toEqual({ f: "fresh", s: 0 });
    expect(of("2026-11-06")).toEqual({ f: "ageing", s: 0 });
    expect(of("2026-10-08")).toEqual({ f: "ageing", s: 0 });
    expect(of("2026-10-07")).toEqual({ f: "due", s: 0 });
    expect(of("2026-09-08")).toEqual({ f: "due", s: 0 });
    expect(of("2026-09-07")).toEqual({ f: "stale", s: 1 });
    expect(of(null)).toEqual({ f: "unknown", s: 1 });
    db.close();
  });
});
