import { test, expect, type Page } from "@playwright/test";
import { signIn, open } from "./support.js";

/**
 * A screen kept for administrators, opened by typing its address, says so in
 * plain words. It used to say "This screen is not part of" the product, which
 * is untrue and reads like a fault (G21 of the 0.3.0 go-live gate).
 */
const PASSWORD = "a-long-role-pages-passphrase";
const stamp = Date.now();
const people = { contributor: `rp-carl-${stamp}`, auditor: `rp-aisha-${stamp}` };

async function signInAs(page: Page, username: string): Promise<void> {
  const res = await page.request.post("/api/v1/auth/login", { data: { username, password: PASSWORD } });
  expect(res.status(), `${username} can sign in`).toBe(200);
}

test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage();
  await signIn(page);
  const csrf = (await page.context().cookies()).find((c) => c.name === "offset_csrf")!.value;
  for (const [role, username] of Object.entries(people)) {
    const res = await page.request.post("/api/v1/users", {
      headers: { "x-csrf-token": csrf },
      data: { username, name: `Role ${role}`, email: `${username}@example.test`, role, password: PASSWORD },
    });
    expect(res.status(), `make the ${role}`).toBe(201);
  }
  await page.close();
});

test("a contributor who types an administrator's address is told it is for administrators", async ({ page }) => {
  await signInAs(page, people.contributor);
  for (const hash of ["people", "backups", "settings", "escalation"]) {
    await open(page, hash);
    const content = page.locator("main.content");
    await expect(content).toContainText("Only administrators can open this page.");
    await expect(content).not.toContainText("is not part of");
  }
  await open(page, "audit");
  await expect(page.locator("main.content")).toContainText("Only administrators and auditors can open this page.");
});

test("an auditor opens the audit trail, and is told the administrators' pages are theirs", async ({ page }) => {
  await signInAs(page, people.auditor);
  await open(page, "audit");
  await expect(page.locator("main.content")).not.toContainText("can open this page");
  await open(page, "people");
  await expect(page.locator("main.content")).toContainText("Only administrators can open this page.");
});
