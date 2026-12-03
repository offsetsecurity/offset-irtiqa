import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Started to answer other machines with no certificate, the server refuses
 * and says how to fix it. The way it names must be one the screens have:
 * the Settings tab is "HTTPS" (0.3.0 go-live, Help check: it said
 * "Settings -> HTTPS certificate").
 */
describe("start-up refusal without a certificate", () => {
  it("refuses, and names the Settings tab as the screens do", () => {
    const tsx = createRequire(import.meta.url).resolve("tsx/cli");
    // Its own empty folder, so nothing beside the test database (a certificate
    // left by another test, say) can change what it does.
    const dir = mkdtempSync(join(tmpdir(), "offset-startup-"));
    const run = spawnSync(process.execPath, [tsx, "src/server.ts"], {
      env: {
        ...process.env,
        HOST: "0.0.0.0",
        ALLOW_INSECURE_NETWORK: "false",
        TLS_CERT_FILE: "",
        TLS_KEY_FILE: "",
        SESSION_SECRET: "x".repeat(64),
        FIELD_ENC_KEY: "0".repeat(64),
        DATABASE_URL: `file:${join(dir, "offset.db")}`,
      },
      encoding: "utf8",
      timeout: 60_000,
    });
    rmSync(dir, { recursive: true, force: true });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Refusing to start.");
    expect(run.stderr).toContain("Settings -> HTTPS.");
    expect(run.stderr).not.toContain("HTTPS certificate");
  }, 90_000);
});
