import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { signIn, open, has, watchErrors } from "./support.js";

/**
 * 0.3.1 item 7: a register of more than 1,000 rows shows one page at a time
 * and the server searches, filters and counts it. A small register is loaded
 * whole, as before (the other register tests).
 */
const BULK = 1_050;

async function csrfOf(page: Page): Promise<string> {
  return (await page.context().cookies()).find((c) => c.name === "offset_csrf")!.value;
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(300_000);
  const page = await browser.newPage();
  await signIn(page);
  const csrf = await csrfOf(page);
  for (let i = 0; i < BULK; i++) {
    const res = await page.request.post("/api/v1/assets", {
      headers: { "x-csrf-token": csrf },
      data: { name: `Bulk asset ${String(i).padStart(4, "0")}`, owner: "Bo Bulk", criticality: i < 40 ? "High" : "Low" },
    });
    expect(res.status()).toBe(201);
  }
  const res = await page.request.post("/api/v1/assets", {
    headers: { "x-csrf-token": csrf },
    data: { name: "Needle in the bulk", owner: "Nia Needle", criticality: "Medium" },
  });
  expect(res.status()).toBe(201);
  await page.close();
});

test("a register of more than 1,000 rows shows a page, and the server searches, filters and counts it", async ({ page }) => {
  const errors = watchErrors(page);
  await signIn(page);
  const head = (await (await page.request.get("/api/v1/assets?limit=1")).json()) as { all: number; counts: { criticality: Record<string, number> } };
  expect(head.all).toBeGreaterThan(1_000);

  await open(page, "assets");
  const rows = page.locator(".card.reg tbody tr");
  await expect(rows).toHaveCount(100);
  await expect(page.locator(".reg-chips button").first()).toContainText(String(head.all));
  await expect(page.locator(".toolbar-note")).toHaveText(`100 of ${head.all}`);

  await page.getByRole("button", { name: /^Show 100 more$/ }).click();
  await expect(rows).toHaveCount(200);

  await page.getByRole("searchbox", { name: "Search assets" }).fill("needle");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Needle in the bulk");
  await expect(page.locator(".reg-more")).toHaveCount(0);

  await page.getByRole("searchbox", { name: "Search assets" }).fill("");
  await page.locator(".reg-chips button", { hasText: "High" }).click();
  await expect(page.locator(".toolbar-note")).toHaveText(`${Math.min(100, head.counts.criticality["High"]!)} of ${head.counts.criticality["High"]}`);
  await expect(page.locator(".reg-chips button", { hasText: "High" })).toContainText(String(head.counts.criticality["High"]));
  expect(errors).toEqual([]);
});

test("Export CSV on a big register holds every matching row, not only the page", async ({ page }) => {
  test.skip(!has("csv"), "this product has no spreadsheet export");
  await signIn(page);
  await open(page, "assets");
  await page.getByRole("searchbox", { name: "Search assets" }).fill("bulk asset");
  await expect(page.locator(".toolbar-note")).toHaveText(`100 of ${BULK}`);
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export CSV" }).click()]);
  const text = readFileSync((await download.path())!, "utf8");
  expect(text.trim().split(/\r?\n/).length).toBe(BULK + 1);
});
