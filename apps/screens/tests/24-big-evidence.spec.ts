import { test, expect } from "@playwright/test";
import { signIn, open, watchErrors } from "./support.js";

/**
 * 0.3.1 item 7: an evidence list of more than 1,000 items shows one page at a
 * time; the server searches it and filters it by age, and the age boxes count
 * the whole list. A small list is loaded whole, as before.
 */
const BULK = 1_050;
/** Different each run, so a second run on the same database finds one item. */
const NEEDLE = `Nia Needle ${Date.now()}`;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(300_000);
  const page = await browser.newPage();
  await signIn(page);
  const csrf = (await page.context().cookies()).find((c) => c.name === "offset_csrf")!.value;
  const have = ((await (await page.request.get("/api/v1/evidence?limit=1")).json()) as { all: number }).all;
  for (let i = have; i < BULK; i++) {
    const res = await page.request.post("/api/v1/evidence", {
      headers: { "x-csrf-token": csrf },
      data: { name: `Bulk evidence ${String(i).padStart(4, "0")}`, owner: "Bo Bulk" },
    });
    expect(res.status()).toBe(201);
  }
  const needle = await page.request.post("/api/v1/evidence", {
    headers: { "x-csrf-token": csrf },
    data: { name: `Needle evidence ${Date.now()}`, owner: NEEDLE, collectedDate: new Date().toISOString().slice(0, 10) },
  });
  expect(needle.status()).toBe(201);
  await page.close();
});

test("an evidence list of more than 1,000 items shows a page, and the server searches and filters it", async ({ page }) => {
  const errors = watchErrors(page);
  await signIn(page);
  const head = (await (await page.request.get("/api/v1/evidence?limit=1")).json()) as { all: number };
  const fresh = (await (await page.request.get("/api/v1/evidence?limit=1&freshness=fresh")).json()) as { total: number };
  expect(head.all).toBeGreaterThan(1_000);

  await open(page, "evidence");
  const rows = page.locator("main.content table tbody tr");
  await expect(rows).toHaveCount(100);
  await expect(page.locator(".toolbar-note")).toHaveText(`100 of ${head.all}`);
  await expect(page.locator("main.content")).toContainText(`${fresh.total} of ${head.all}`);

  await page.getByRole("button", { name: /^Show 100 more$/ }).click();
  await expect(rows).toHaveCount(200);

  await page.getByRole("searchbox", { name: "Search evidence" }).fill(NEEDLE);
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Needle evidence");

  await page.getByRole("searchbox", { name: "Search evidence" }).fill("");
  await page.getByRole("combobox", { name: "Age" }).selectOption("fresh");
  await expect(page.locator(".toolbar-note")).toHaveText(`${Math.min(100, fresh.total)} of ${fresh.total}`);
  expect(errors).toEqual([]);
});

test("a link to evidence that is not on the first page of a big list opens it, even when its answer is slow", async ({ page }) => {
  const errors = watchErrors(page);
  await signIn(page);
  const head = (await (await page.request.get("/api/v1/evidence?limit=1")).json()) as { all: number };
  const last = (await (await page.request.get(`/api/v1/evidence?limit=1&offset=${head.all - 1}`)).json()) as { evidence: { id: string; name: string }[] };
  const item = last.evidence[0]!;
  await page.route(`**/api/v1/evidence/${item.id}`, async (route) => {
    const res = await route.fetch();
    await new Promise((r) => setTimeout(r, 500));
    await route.fulfill({ response: res });
  });
  await page.goto(`/#/evidence/${item.id}?fix=owner`);
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("dialog").locator("input").first()).toHaveValue(item.name);
  expect(errors).toEqual([]);
});
