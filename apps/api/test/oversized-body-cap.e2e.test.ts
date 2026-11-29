import { describe, it, expect, beforeAll, afterAll } from "vitest";
import net, { type AddressInfo } from "node:net";
import { buildApp } from "../src/app.js";
import { migrate } from "../src/db/migrate.js";
import { pool } from "../src/db/pool.js";

/**
 * Go-live gate for 0.3.0 (Critic S6): a refused, too-large body is read and
 * thrown away so the sender gets its 413, but only so far. Before, anyone
 * could declare a gigabyte to the sign-in address and make the server take it
 * in at full speed until the ten-minute body limit.
 */
const DB = process.env["E2E_DATABASE_URL"];
const maybe = DB ? describe : describe.skip;

/** Pushes `total` bytes as fast as the socket takes them; says how much went and what came back. */
const push = (port: number, head: string, total: number, waitMs: number) =>
  new Promise<{ status: number; sentMB: number; closedAfter: number }>((resolve) => {
    const started = Date.now();
    let got = "";
    let sent = 0;
    let done = false;
    const chunk = Buffer.alloc(256 * 1024, 0x61);
    const sock = net.connect({ host: "127.0.0.1", port }, () => {
      sock.write(head);
      const more = (): void => {
        while (!done && sent < total) {
          sent += chunk.length;
          if (!sock.write(chunk)) { sock.once("drain", more); return; }
        }
      };
      more();
    });
    const finish = (): void => {
      if (done) return;
      done = true;
      const m = /^HTTP\/1\.1 (\d{3})/.exec(got);
      resolve({ status: m ? Number(m[1]) : 0, sentMB: Math.round(sent / 1048576), closedAfter: Date.now() - started });
      sock.destroy();
    };
    sock.on("data", (d: Buffer) => { got += d.toString("latin1"); });
    sock.on("error", finish);
    sock.on("close", finish);
    setTimeout(finish, waitMs);
  });

maybe("a too-large body is not read for ever", () => {
  beforeAll(async () => { await migrate(); }, 60_000);
  afterAll(async () => { await pool.end(); });

  it("a declared gigabyte gets its 413, and the connection is closed after a few megabytes, not at the body limit", async () => {
    const live = await buildApp();
    await live.listen({ port: 0, host: "127.0.0.1" });
    const port = (live.server.address() as AddressInfo).port;
    try {
      const GB = 1024 * 1024 * 1024;
      const big = push(port, `POST /api/v1/auth/login HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${GB}\r\n\r\n`, GB, 20_000);
      // Others are served meanwhile.
      expect((await fetch(`http://127.0.0.1:${port}/api/v1/health`)).status).toBe(200);
      const r = await big;
      expect(r.status, "the 413 still reaches the sender").toBe(413);
      expect(r.closedAfter, "closed long before the ten-minute body limit").toBeLessThan(15_000);
      expect(r.sentMB, "the server stopped taking it in").toBeLessThan(200);
    } finally {
      await live.close();
    }
  }, 40_000);

  it("the same with no length declared: the 413, then the connection closed", async () => {
    const live = await buildApp();
    await live.listen({ port: 0, host: "127.0.0.1" });
    const port = (live.server.address() as AddressInfo).port;
    try {
      // One endless chunk, so the parser hits the 2 MB limit, then the drain cap.
      const r = await push(port, `POST /api/v1/auth/login HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n40000000\r\n`, 1024 * 1024 * 1024, 20_000);
      expect(r.status).toBe(413);
      expect(r.closedAfter).toBeLessThan(15_000);
      expect(r.sentMB).toBeLessThan(200);
    } finally {
      await live.close();
    }
  }, 40_000);
});
