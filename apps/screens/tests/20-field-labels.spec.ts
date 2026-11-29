import { test, expect } from "@playwright/test";
import { signIn, open } from "./support.js";

/**
 * WCAG 2.2 AA 1.3.1, 3.3.2 and 4.1.2 (go-live gate for 0.3.0, 29 Nov 2026):
 * every search box, filter menu and field in a list has a name a screen
 * reader can read out. A placeholder is not one: it goes when typing starts.
 */
test.beforeEach(async ({ page }) => { await signIn(page); });

test("every field and menu on every screen in the menu has a name", async ({ page }) => {
  await open(page, "dashboard");
  const routes = await page.evaluate(() =>
    [...new Set([...document.querySelectorAll('a[href^="#/"]')].map((a) => a.getAttribute("href")!.slice(2)))]);
  expect(routes.length).toBeGreaterThan(10);
  const missing: string[] = [];
  for (const route of routes) {
    await open(page, route);
    await page.waitForTimeout(400);
    const found = await page.evaluate(() => {
      const named = (el: HTMLElement): boolean => {
        const by = el.getAttribute("aria-labelledby");
        const text = el.getAttribute("aria-label")
          || (by ? by.split(" ").map((id) => document.getElementById(id)?.textContent ?? "").join(" ") : "")
          || [...((el as HTMLInputElement).labels ?? [])].map((l) => l.textContent).join(" ")
          || el.getAttribute("title") || "";
        return text.trim().length > 0;
      };
      const out: string[] = [];
      for (const el of document.querySelectorAll<HTMLElement>("input:not([type=hidden]), select, textarea")) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && !named(el)) out.push(el.outerHTML.slice(0, 80));
      }
      return out;
    });
    if (found.length) missing.push(`${route}: ${found.length}, e.g. ${found[0]}`);
  }
  expect(missing, missing.join("\n")).toEqual([]);
});
