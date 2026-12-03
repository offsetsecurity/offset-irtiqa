import { test, expect } from "@playwright/test";
import { signIn, open, watchErrors } from "./support.js";

/**
 * 0.3.1 item 7: a risk register of more than 1,000 risks shows one page at a
 * time; the server searches and filters it, and the heat map and the counts
 * are the whole register's. A small register is loaded whole, as before.
 */
const BULK = 1_050;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(300_000);
  const page = await browser.newPage();
  await signIn(page);
  const csrf = (await page.context().cookies()).find((c) => c.name === "offset_csrf")!.value;
  const have = ((await (await page.request.get("/api/v1/risks?limit=1")).json()) as { all: number }).all;
  for (let i = have; i < BULK; i++) {
    const res = await page.request.post("/api/v1/risks", {
      headers: { "x-csrf-token": csrf },
      data: { title: `Bulk risk ${String(i).padStart(4, "0")}`, likelihood: 1 + (i % 5), impact: 1 + ((i * 2) % 5), owner: "Bo Bulk" },
    });
    expect(res.status()).toBe(201);
  }
  const needle = await page.request.post("/api/v1/risks", {
    headers: { "x-csrf-token": csrf },
    data: { title: `Needle risk ${Date.now()}`, likelihood: 5, impact: 5, owner: "Nia Needle" },
  });
  expect(needle.status()).toBe(201);
  await page.close();
});

test("a risk register of more than 1,000 risks shows a page, and the server searches and filters it", async ({ page }) => {
  const errors = watchErrors(page);
  await signIn(page);
  const head = (await (await page.request.get("/api/v1/risks?limit=1")).json()) as { all: number };
  const critical = (await (await page.request.get("/api/v1/risks?limit=1&band=critical")).json()) as { total: number };
  expect(head.all).toBeGreaterThan(1_000);

  await open(page, "risks");
  const rows = page.locator("main.content table tbody tr");
  await expect(rows).toHaveCount(100);
  await expect(page.locator(".toolbar-note")).toHaveText(`100 of ${head.all}`);
  await expect(page.getByText(`All ${head.all} plotted`)).toBeVisible();

  await page.getByRole("button", { name: /^Show 100 more$/ }).click();
  await expect(rows).toHaveCount(200);

  await page.getByRole("searchbox", { name: "Search risks" }).fill("nia needle");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Needle risk");

  await page.getByRole("searchbox", { name: "Search risks" }).fill("");
  await page.getByRole("combobox", { name: "Band" }).selectOption("critical");
  await expect(page.locator(".toolbar-note")).toHaveText(`${Math.min(100, critical.total)} of ${critical.total}`);
  expect(errors).toEqual([]);
});

test("a link to a risk that is not on the first page of a big register opens it", async ({ page }) => {
  const errors = watchErrors(page);
  await signIn(page);
  // The register is in score order, highest first: the last page holds a low one.
  const head = (await (await page.request.get("/api/v1/risks?limit=1")).json()) as { all: number };
  const last = (await (await page.request.get(`/api/v1/risks?limit=1&offset=${head.all - 1}`)).json()) as { risks: { id: string; title: string }[] };
  const low = last.risks[0]!;
  // The answer for that one risk comes slowly, as on a busy server: it must
  // still open once the address has been cleared.
  await page.route(`**/api/v1/risks/${low.id}`, async (route) => {
    const res = await route.fetch();
    await new Promise((r) => setTimeout(r, 500));
    await route.fulfill({ response: res });
  });
  await page.goto(`/#/risks/${low.id}?fix=owner`);
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("dialog").locator("input").first()).toHaveValue(low.title);
  expect(errors).toEqual([]);
});
