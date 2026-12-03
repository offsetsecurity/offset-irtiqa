import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * compose.yaml gives the application its health check itself, the same one
 * the image carries. Docker reads the image's; Podman ignores a HEALTHCHECK
 * kept in an OCI image, so on Podman `compose up` stopped with "no
 * healthcheck configured" where the worker and updater wait for a healthy
 * application (0.3.0 post-release check, 1 Dec 2026).
 */
const root = resolve(process.cwd(), "../..");
const compose = readFileSync(resolve(root, "deploy/docker/compose.yaml"), "utf8");
const dockerfile = readFileSync(resolve(root, "deploy/docker/Dockerfile"), "utf8");

/** The text of one top-level service, from its name to the next service. */
const service = (name: string): string => {
  const start = compose.indexOf(`\n  ${name}:\n`);
  expect(start, `service ${name}`).toBeGreaterThan(-1);
  const rest = compose.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][\w-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
};

describe("compose.yaml health check", () => {
  it("gives the application the same health check as its image", () => {
    const image = /HEALTHCHECK [^\n]*\\\n\s*CMD (node -e "[^\n]+")/.exec(dockerfile)?.[1];
    expect(image, "the Dockerfile's HEALTHCHECK").toBeTruthy();
    const script = /node -e "([^\n]+)"/.exec(image!)![1]!;

    const app = service("app");
    expect(app).toMatch(/\n {4}healthcheck:\n/);
    expect(app).toContain(script);
    expect(app).not.toMatch(/healthcheck:\n\s+disable: true/);
  });

  it("keeps it switched off for the worker and the updater, which listen on nothing", () => {
    for (const name of ["worker", "updater"]) {
      expect(service(name)).toMatch(/healthcheck:\n\s+disable: true/);
    }
  });
});
