import { test, expect } from "@playwright/test";
import { signIn, open } from "./support.js";

/**
 * 0.3.1 item 7: with more than 1,000 risks none of these screens reads the
 * whole risk register through its list. (The Golden thread draws every risk
 * through its own route, by design.)
 * The app used to read it on every change of screen to fill the pick-lists,
 * and the Dashboard read it to show the top five.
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
      data: { title: `Whole list risk ${i} ${Date.now()}`, likelihood: 1 + (i % 5), impact: 2 },
    });
    expect(res.status()).toBe(201);
  }
  await page.close();
});

test("these screens do not read the whole risk list, and pick-lists are read only where they are used", async ({ page }) => {
  test.setTimeout(120_000);
  const asked: string[] = [];
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname === "/api/v1/risks" || u.pathname === "/api/v1/risks/options") asked.push(u.pathname + u.search);
  });
  await signIn(page);
  // A change of `#/` address is not a page load, and "networkidle" would
  // already be true: each visit starts from a blank page, so the wait is real.
  const visit = async (hash: string): Promise<string[]> => {
    await page.goto("about:blank");
    asked.length = 0;
    let api = 0;
    const count = (r: { url(): string }): void => { if (r.url().includes("/api/v1/")) api++; };
    page.on("request", count);
    await open(page, hash);
    await page.waitForLoadState("networkidle");
    page.off("request", count);
    // The app itself asks three times on any load; the screen must ask as well.
    expect(api, `${hash} asked the server for something`).toBeGreaterThan(3);
    return [...asked];
  };
  const pickers = ["assets", "tasks", "incidents", "vendors", "objectives"];
  for (const hash of ["getready", "dashboard", "controls", "policies", "evidence", "risks", "thread", "calendar", "findings", "training", "reviews", "auditor", "reports", ...pickers]) {
    const got = await visit(hash);
    expect(got, `${hash} reads the whole register`).not.toContain("/api/v1/risks");
    if (pickers.includes(hash)) expect(got, `${hash} links to risks`).toContain("/api/v1/risks/options");
    else expect(got, `${hash} has no risk pick-list`).not.toContain("/api/v1/risks/options");
  }
});

test("a register's form still offers the risks to link, and the Dashboard its top five", async ({ page }) => {
  await signIn(page);
  const top = (await (await page.request.get("/api/v1/risks?limit=1")).json()) as { risks: { title: string }[] };
  await open(page, "dashboard");
  await expect(page.locator("main.content")).toContainText(top.risks[0]!.title);
  await open(page, "assets");
  await page.getByRole("button", { name: /^Add asset$/ }).first().click();
  await expect(page.getByRole("dialog")).toContainText("Exposed to");
  await expect(page.getByRole("dialog").locator("option", { hasText: top.risks[0]!.title }).first()).toBeAttached();
});

test("while the risks are on their way the form says so, not that there are none", async ({ page }) => {
  await signIn(page);
  let release = (): void => {};
  const held = new Promise<void>((r) => { release = r; });
  await page.route("**/api/v1/risks/options", async (route) => { await held; await route.continue(); });
  await open(page, "assets");
  await page.getByRole("button", { name: /^Add asset$/ }).first().click();
  const form = page.getByRole("dialog");
  await expect(form).toContainText("Loading the risks");
  await expect(form).not.toContainText("No risks yet");
  release();
  await expect(form).not.toContainText("Loading the risks");
});
