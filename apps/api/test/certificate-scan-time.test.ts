import { describe, expect, it } from "vitest";
import { CertificateError, prepareUpload } from "../src/tls/certificate.js";

/** A file of opening lines that never close must be refused at once, not scanned over and over. */
describe("reading a certificate upload", () => {
  for (const kind of ["CERTIFICATE", "PRIVATE KEY"]) {
    it(`refuses a file full of unclosed ${kind} lines quickly`, () => {
      const text = `-----BEGIN ${kind}-----\n`.repeat(9000);
      const files = [{ name: "a.pem", data: Buffer.from(text).toString("base64") }];
      const started = Date.now();
      expect(() => prepareUpload(files, "")).toThrow(CertificateError);
      expect(Date.now() - started).toBeLessThan(500);
    });
  }
});
