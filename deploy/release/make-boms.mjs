#!/usr/bin/env node
/**
 * Writes the SBOM and the CBOM of a release, as CycloneDX 1.6 JSON.
 *
 *   node deploy/release/make-boms.mjs \
 *     --app ghcr.io/offsetsecurity/offset-ascend@sha256:... \
 *     --updater ghcr.io/offsetsecurity/offset-ascend-updater@sha256:... \
 *     --version 0.3.3 --out dist/boms [--audit audit.json] [--engine docker]
 *
 * Run from the root of the source the images were built from.
 *
 * SBOM, one for each image: what is really inside it, read from the image
 * itself - every npm package with its own declared licence, the Alpine
 * packages from the package database, Node.js with its OpenSSL - plus the
 * libraries compiled into the browser bundle, which are no longer packages by
 * the time they ship. `--audit` is `pnpm audit --prod --json`; its advisories
 * become the SBOM's vulnerabilities.
 *
 * CBOM: every use of cryptography in the product's own code, with the file and
 * line, the keys and secrets it handles and the protocols it speaks. Each entry
 * names a line of code it expects to find. When the code moves, this stops with
 * the line it could not find, so the CBOM is updated with the code instead of
 * quietly describing an older version.
 *
 * Check both with check-boms.py before they are published.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { posix } from "node:path";

const args = { engine: "docker" };
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, "")] = process.argv[i + 1];
for (const required of ["app", "updater", "version", "out"]) {
  if (!args[required]) {
    console.error(`Missing --${required}`);
    process.exit(1);
  }
}
if (!/^\d+\.\d+\.\d+$/.test(args.version)) {
  console.error(`--version must be x.y.z, not ${args.version}`);
  process.exit(1);
}

const VERSION = args.version;
const NOW = new Date().toISOString().replace(/\.\d+Z$/, "Z");
const PRODUCT = "Offset Irtiqa";
const SLUG = "offset-irtiqa";
const APP_REF = `${SLUG}@${VERSION}`;
const read = (path) => readFileSync(path, "utf8");
const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
const COMMIT = process.env.GITHUB_SHA || git("rev-parse", "HEAD");

/** Runs a program inside the image, with no network and nothing mounted. */
const inImage = (image, entrypoint, ...cmd) =>
  execFileSync(args.engine, ["run", "--rm", "--network", "none", "--entrypoint", entrypoint, image, ...cmd], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });

// Reads every package under /app/node_modules/.pnpm, from its own package.json.
const COLLECT_NPM = `
const fs = require("fs"), path = require("path");
const base = "/app/node_modules/.pnpm", out = new Map();
for (const d of fs.readdirSync(base)) {
  const nm = path.join(base, d, "node_modules");
  if (d === "node_modules" || d.startsWith(".") || !fs.existsSync(nm)) continue;
  const names = [];
  for (const e of fs.readdirSync(nm)) {
    if (e.startsWith("@")) for (const s of fs.readdirSync(path.join(nm, e))) names.push(e + "/" + s);
    else names.push(e);
  }
  const folder = d.replace(/\\+/g, "/");
  const own = names.find((n) => folder.startsWith(n + "@"));
  if (!own) continue;
  const dir = path.join(nm, own);
  const pj = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  const lic = typeof pj.license === "string" ? pj.license
    : pj.license && pj.license.type ? pj.license.type
    : Array.isArray(pj.licenses) ? pj.licenses.map((l) => l.type).join(" OR ") : "";
  const repo = typeof pj.repository === "string" ? pj.repository : (pj.repository && pj.repository.url) || "";
  const files = fs.readdirSync(dir);
  out.set(pj.name + "@" + pj.version, {
    name: pj.name, version: pj.version, license: lic, homepage: pj.homepage || repo,
    native: files.includes("binding.gyp") || files.includes("prebuilds"),
  });
}
console.log(JSON.stringify([...out.values()].sort((a, b) => (a.name + "@" + a.version).localeCompare(b.name + "@" + b.version))));
`;

// A scoped name's leading @ is written %40 in a package URL; the one before the version is not.
const purlNpm = (name, version) => `pkg:npm/${name.startsWith("@") ? `%40${name.slice(1)}` : name}@${version}`;
const licences = (expr) =>
  !expr ? [{ license: { name: "NOASSERTION" } }]
  : /^[A-Za-z0-9.\-+]+$/.test(expr) ? [{ license: { id: expr } }]
  : [{ expression: expr }];

// SHA-512 of each npm package, as pnpm checked it when it installed them.
const integrity = new Map();
for (const m of read("pnpm-lock.yaml").matchAll(/^ {2}'?(@?[^@\s']+(?:\/[^@\s']+)?)@([^':\s]+)'?:\n {4}resolution: \{integrity: (sha512-[A-Za-z0-9+/=]+)/gm)) {
  integrity.set(`${m[1]}@${m[2]}`, Buffer.from(m[3].slice("sha512-".length), "base64").toString("hex"));
}

/** What one image holds. */
function look(image) {
  const id = execFileSync(args.engine, ["image", "inspect", "--format", "{{.Id}}", image], { encoding: "utf8" }).trim();
  const node = JSON.parse(inImage(image, "node", "-p", "JSON.stringify(process.versions)"));
  const npm = JSON.parse(inImage(image, "node", "-e", COLLECT_NPM));
  const alpine = inImage(image, "cat", "/etc/alpine-release").trim();
  const apk = [];
  for (const block of inImage(image, "cat", "/lib/apk/db/installed").split(/\n\n+/)) {
    const field = (k) => block.match(new RegExp(`^${k}:(.*)$`, "m"))?.[1];
    if (field("P")) apk.push({ name: field("P"), version: field("V"), licence: field("L"), description: field("T"), url: field("U") });
  }
  return { image, id, node, npm, alpine, apk };
}

function components(seen, layer) {
  const list = [];
  list.push({
    type: "platform",
    "bom-ref": `pkg:generic/nodejs@${seen.node.node}`,
    name: "Node.js",
    version: seen.node.node,
    description: "The JavaScript runtime the product runs on, from the node:24-alpine base image",
    licenses: [{ license: { id: "MIT" } }],
    purl: `pkg:generic/nodejs@${seen.node.node}`,
    properties: [
      { name: "offset:bundled-openssl", value: seen.node.openssl },
      { name: "offset:v8", value: seen.node.v8 },
    ],
  });
  for (const p of seen.npm) {
    const c = {
      type: "library",
      "bom-ref": purlNpm(p.name, p.version),
      name: p.name,
      version: p.version,
      purl: purlNpm(p.name, p.version),
      scope: "required",
      licenses: licences(p.license),
    };
    const props = [];
    if (!p.license) props.push({ name: "offset:note", value: "The package's own package.json declares no licence" });
    if (p.native) props.push({ name: "offset:native-code", value: "ships compiled code" });
    if (props.length) c.properties = props;
    const hash = integrity.get(`${p.name}@${p.version}`);
    if (hash) c.hashes = [{ alg: "SHA-512", content: hash }];
    const site = (p.homepage || "").replace(/^git\+/, "").replace(/\.git$/, "");
    if (/^https:\/\//.test(site)) c.externalReferences = [{ type: "website", url: site }];
    list.push(c);
  }
  for (const p of seen.apk) {
    const c = {
      type: "library",
      "bom-ref": `pkg:apk/alpine/${p.name}@${p.version}`,
      name: p.name,
      version: p.version,
      description: p.description,
      purl: `pkg:apk/alpine/${p.name}@${p.version}?arch=x86_64&distro=alpine-${seen.alpine}`,
      scope: "required",
      licenses: p.licence ? [{ expression: p.licence }] : [{ license: { name: "NOASSERTION" } }],
      properties: [{ name: "offset:layer", value: `the base image, Alpine Linux ${seen.alpine}` }],
    };
    list.push(c);
  }
  const web = JSON.parse(read("apps/web/package.json"));
  for (const [name, range] of Object.entries(web.dependencies ?? {}).sort()) {
    const version = range.replace(/^[\^~]/, "");
    list.push({
      type: "library",
      "bom-ref": `web:${purlNpm(name, version)}`,
      name,
      version,
      purl: purlNpm(name, version),
      scope: "required",
      properties: [{ name: "offset:layer", value: "compiled into the browser bundle; the version is the range in apps/web/package.json, the exact one is in pnpm-lock.yaml" }],
    });
  }
  return list.concat(layer ?? []);
}

/** pnpm audit's advisories, as CycloneDX vulnerabilities. Not judged here: each is left in triage. */
function vulnerabilities(list) {
  if (!args.audit) return { vulns: [], note: "Not checked: no audit was given" };
  const audit = JSON.parse(read(args.audit));
  // pnpm audit also prints JSON when it could not ask the registry. That is not
  // "nothing found", and must not be published as if it were.
  if (!audit.metadata?.vulnerabilities || typeof audit.advisories !== "object") {
    console.error(`${args.audit} is not a finished pnpm audit: ${JSON.stringify(audit).slice(0, 300)}`);
    process.exit(1);
  }
  const refs = new Set(list.map((c) => c["bom-ref"]));
  const vulns = [];
  for (const a of Object.values(audit.advisories ?? {})) {
    const versions = [...new Set((a.findings ?? []).map((f) => f.version))];
    // A package compiled into the browser bundle is listed under "web:" too.
    const affects = versions
      .flatMap((v) => [purlNpm(a.module_name, v), `web:${purlNpm(a.module_name, v)}`])
      .filter((r) => refs.has(r))
      .map((ref) => ({ ref }));
    if (!affects.length) continue;
    vulns.push({
      "bom-ref": `vuln/${a.github_advisory_id || a.id}/${a.module_name}`,
      id: a.github_advisory_id || String(a.id),
      source: { name: "GitHub Advisory Database", url: a.url },
      ratings: [{ severity: { critical: "critical", high: "high", moderate: "medium", low: "low", info: "info" }[a.severity] ?? "unknown", method: "other" }],
      description: a.title,
      affects,
      analysis: { state: "in_triage", detail: "Listed by pnpm audit --prod when this release was built; see the release's security report" },
    });
  }
  return { vulns, note: `pnpm audit --prod when this release was built: ${vulns.length} advisories in what ships` };
}

function sbom(seen, name, description, layer) {
  const list = components(seen, layer);
  const { vulns, note } = vulnerabilities(list);
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    serialNumber: `urn:uuid:${randomUUID()}`,
    version: 1,
    metadata: {
      timestamp: NOW,
      tools: { components: [{ type: "application", name: "make-boms.mjs", version: "1", description: "deploy/release/make-boms.mjs, read from the image itself" }] },
      component: {
        type: "container",
        "bom-ref": `${SLUG}-${name}@${VERSION}`,
        name: `${PRODUCT} ${name}`,
        version: VERSION,
        description,
        supplier: { name: "Offset Security" },
        licenses: [{ license: { id: "Apache-2.0" } }],
        properties: [
          { name: "offset:image", value: seen.image },
          { name: "offset:image-id", value: seen.id },
          { name: "offset:source-commit", value: COMMIT },
          { name: "offset:base", value: `node:24-alpine (Alpine Linux ${seen.alpine}, Node.js ${seen.node.node})` },
          { name: "offset:scope", value: "Everything the image ships. Not included: the build stage and development tools, and the links between packages, which are in pnpm-lock.yaml" },
          { name: "offset:vulnerabilities", value: note },
        ],
      },
    },
    components: list,
    vulnerabilities: vulns,
  };
}

// ── CBOM ─────────────────────────────────────────────────────────────────────
function occ(file, needle) {
  const path = posix.join("apps/api/src", file);
  const lines = read(path).split("\n");
  const at = lines.findIndex((l) => l.includes(needle));
  if (at < 0) {
    console.error(`CBOM: "${needle}" is no longer in ${path}. The code has moved: update make-boms.mjs with it.`);
    process.exit(1);
  }
  return { location: path, line: at + 1 };
}

function cbom(seen) {
  const crypto = [];
  const algo = (ref, name, primitive, params, description, usedFor, occurrences) =>
    crypto.push({
      type: "cryptographic-asset",
      "bom-ref": ref,
      name,
      description,
      cryptoProperties: {
        assetType: "algorithm",
        algorithmProperties: { primitive, executionEnvironment: "software-plain-ram", implementationPlatform: "x86_64", certificationLevel: ["none"], ...params },
      },
      evidence: { occurrences },
      properties: [{ name: "offset:used-for", value: usedFor }],
    });
  algo("crypto/algo/argon2id", "Argon2id", "kdf", { parameterSetIdentifier: "m=19456 KiB, t=2, p=1", cryptoFunctions: ["keyderive"], classicalSecurityLevel: 128 },
    "Password hashing (RFC 9106), OWASP parameters, through the argon2 package", "Every person's password. Unknown names are checked against a stand-in hash, so the time taken does not show who exists",
    [occ("auth/password.ts", "argon2.argon2id"), occ("routes/auth.ts", "standIn ??=")]);
  algo("crypto/algo/aes-256-gcm", "AES-256-GCM", "ae", { mode: "gcm", parameterSetIdentifier: "256", cryptoFunctions: ["keygen", "encrypt", "decrypt", "tag"], classicalSecurityLevel: 256, nistQuantumSecurityLevel: 5 },
    "Authenticated encryption with a random 96-bit nonce; the full 16-byte tag is always required", "Stored secrets: the mail server password and a certificate's .pfx passphrase",
    [occ("lib/secrets.ts", 'const ALGORITHM = "aes-256-gcm"'), occ("lib/secrets.ts", "const IV_BYTES")]);
  algo("crypto/algo/hmac-sha256", "HMAC-SHA-256", "mac", { parameterSetIdentifier: "256", cryptoFunctions: ["tag", "verify"], classicalSecurityLevel: 256 },
    "Keyed with SESSION_SECRET and compared in constant time", "Signing the session cookie",
    [occ("auth/session.ts", 'createHmac("sha256"')]);
  algo("crypto/algo/sha-256", "SHA-256", "hash", { parameterSetIdentifier: "256", cryptoFunctions: ["digest"], classicalSecurityLevel: 128 },
    "A plain hash, never a password hash", "Backup and evidence file integrity, migration checksums, release file checks, and stretching a development FIELD_ENC_KEY to length",
    [occ("backup/service.ts", 'createHash("sha256")'), occ("db/migrate.ts", 'createHash("sha256")'), occ("lib/files.ts", 'createHash("sha256")'),
     occ("update/release.ts", 'createHash("sha256")'), occ("lib/secrets.ts", 'createHash("sha256")')]);
  algo("crypto/algo/ed25519", "Ed25519", "signature", { curve: "curve25519", cryptoFunctions: ["verify"], classicalSecurityLevel: 128, nistQuantumSecurityLevel: 0 },
    "Verification only; the signing key is not in the product", "Checking that an update was signed by Offset Security before anything is installed",
    [occ("update/release.ts", "verify(null, body"), occ("update/release.ts", "TRUSTED_KEYS")]);
  algo("crypto/algo/csprng", "Cryptographically secure random generator (OpenSSL, through Node.js crypto)", "drbg", { cryptoFunctions: ["generate"] },
    "randomBytes, randomInt and randomUUID. Math.random names only a temporary upload file, never a secret", "Session ids, CSRF values, temporary passwords, evidence storage names, nonces",
    [occ("auth/session.ts", "randomBytes(32)"), occ("auth/temporary.ts", "randomInt(ALPHABET.length)"), occ("lib/files.ts", "randomBytes(16)"), occ("lib/secrets.ts", "randomBytes(IV_BYTES)")]);
  algo("crypto/algo/ct-compare", "Constant-time comparison (timingSafeEqual)", "other", { cryptoFunctions: ["verify"] },
    "Not an algorithm: how secret values are compared, so the time taken reveals nothing", "Comparing signed cookies and the CSRF value",
    [occ("auth/session.ts", "timingSafeEqual(a, b)")]);

  const suites = [...read("apps/api/src/tls/server.ts").matchAll(/"((?:TLS_|ECDHE-)[A-Z0-9_-]+)"/g)].map((m) => ({ name: m[1] }));
  crypto.push({
    type: "cryptographic-asset", "bom-ref": "crypto/protocol/tls", name: "TLS 1.2 and 1.3 (the web server)",
    description: `HTTPS served by the product when it has a certificate. TLS 1.2 at least, and the cipher suites, are set in the product's code, also when a certificate is changed on the running server: the TLS 1.3 suites, and on TLS 1.2 only ECDHE with AES-GCM or ChaCha20-Poly1305 (Node.js ${seen.node.node}, OpenSSL ${seen.node.openssl})`,
    cryptoProperties: { assetType: "protocol", protocolProperties: { type: "tls", version: "1.2, 1.3", cipherSuites: suites } },
    evidence: { occurrences: [occ("tls/server.ts", "createHttpsServer(")] },
    properties: [
      { name: "offset:key-exchange", value: "As Node.js and OpenSSL negotiate; the product adds no post-quantum or hybrid group of its own" },
      { name: "offset:observation", value: "No CBC, no static RSA key exchange, no DHE" },
    ],
  });
  crypto.push({
    type: "cryptographic-asset", "bom-ref": "crypto/protocol/tls-smtp", name: "TLS to the customer's mail server",
    description: "Implicit TLS or STARTTLS, chosen in Settings, through nodemailer. The certificate is verified unless an administrator turns that off in Settings, for a mail server with a certificate of its own making",
    cryptoProperties: { assetType: "protocol", protocolProperties: { type: "tls", version: "as negotiated" } },
    evidence: { occurrences: [occ("mail/mailer.ts", "rejectUnauthorized: s.rejectUnauthorized"), occ("routes/settings.ts", "rejectUnauthorized: z.boolean().default(true)")] },
  });
  crypto.push({
    type: "cryptographic-asset", "bom-ref": "crypto/protocol/update-https", name: "HTTPS to the release server (updates)",
    description: "Only when an administrator presses the button; the manifest is also checked by its Ed25519 signature and each file by SHA-256",
    cryptoProperties: { assetType: "protocol", protocolProperties: { type: "tls", version: "as negotiated" } },
    evidence: { occurrences: [occ("update/release.ts", "const res = await fetch(url")] },
  });
  crypto.push({
    type: "cryptographic-asset", "bom-ref": "crypto/protocol/updater-to-app", name: "The updater asking the application whether it is up",
    description: "During an update, the updater asks the application on the same machine for its version, over HTTPS when the application serves HTTPS, without checking its certificate: the application's certificate is issued for the name people use, not the internal one. Only the version is read; nothing secret is sent",
    cryptoProperties: { assetType: "protocol", protocolProperties: { type: "tls", version: "as negotiated" } },
    evidence: { occurrences: [occ("updater/common.ts", "rejectUnauthorized: false")] },
  });
  crypto.push({
    type: "cryptographic-asset", "bom-ref": "crypto/cert/server", name: "Server certificate (the customer's, or self-signed)",
    description: "Uploaded in Settings or named in the settings file. Refused when out of date, when the key does not belong to it, or with an RSA key under 2048 bits",
    cryptoProperties: { assetType: "certificate", certificateProperties: { certificateFormat: "X.509", certificateExtension: ".pem/.crt or .pfx" } },
    evidence: { occurrences: [occ("tls/certificate.ts", "bits < 2048")] },
  });

  const material = (ref, name, type, size, algorithmRef, description, where, protectedBy, occurrences) =>
    crypto.push({
      type: "cryptographic-asset", "bom-ref": ref, name, description,
      cryptoProperties: { assetType: "related-crypto-material", relatedCryptoMaterialProperties: { type, size, algorithmRef, state: "active", format: "raw" } },
      evidence: { occurrences },
      properties: [{ name: "offset:where-kept", value: where }, { name: "offset:protected-by", value: protectedBy }],
    });
  material("crypto/mat/session-secret", "SESSION_SECRET", "secret-key", 256, "crypto/algo/hmac-sha256", "Signs session cookies. 32 random bytes made at install; the product does not start without it", "The server's .env file, never the database", "File permissions; kept by the customer", [occ("config.ts", "SESSION_SECRET: z.string")]);
  material("crypto/mat/field-enc-key", "FIELD_ENC_KEY", "secret-key", 256, "crypto/algo/aes-256-gcm", "Encrypts stored secrets. 32 random bytes; a development value that is not 64 hex characters is hashed to length", "The server's .env file", "File permissions; kept by the customer, and needed on a restore", [occ("lib/secrets.ts", "const raw = config.FIELD_ENC_KEY")]);
  material("crypto/mat/session-id", "Session ids and CSRF values", "token", 256, "crypto/algo/csprng", "256 random bits each; the session id is signed in the cookie", "Session ids in the database; cookies in the browser (the session's is HttpOnly)", "HMAC-SHA-256; ended on sign-out, password change and disabling", [occ("auth/session.ts", "const newId")]);
  material("crypto/mat/password-hash", "Password hashes", "digest", 256, "crypto/algo/argon2id", "Argon2id, with a salt of its own for each password", "The users table", "Argon2id; rehashed at sign-in if the settings are raised", [occ("auth/password.ts", "export function hashPassword")]);
  material("crypto/mat/temporary-password", "Temporary passwords", "password", 80, "crypto/algo/csprng", "16 characters from 31 (about 79 bits), used once, and a reset's lasts 30 minutes", "Only its hash, in the password reset table", "Argon2id; spent when used", [occ("auth/temporary.ts", "const ALPHABET =")]);
  material("crypto/mat/evidence-names", "Evidence storage names", "other", 128, "crypto/algo/csprng", "128 random bits as the stored file name, so nobody can guess or choose one", "The evidence folder", "Not secret; cannot be guessed", [occ("lib/files.ts", "randomBytes(16)")]);
  material("crypto/mat/release-key", "Release signing public key", "public-key", 256, "crypto/algo/ed25519", "Offset Security's release key; the private half is in neither the product nor the repository", "Compiled into the product", "Public by nature", [occ("update/release.ts", "TRUSTED_KEYS")]);
  material("crypto/mat/mail-password", "Mail server password and .pfx passphrase", "password", 0, "crypto/algo/aes-256-gcm", "Stored encrypted, so a backup or a copy of the database does not reveal them", "The settings table", "AES-256-GCM under FIELD_ENC_KEY", [occ("lib/secrets.ts", "export function encryptSecret")]);
  material("crypto/mat/server-private-key", "Server certificate private key", "private-key", 0, "crypto/algo/aes-256-gcm", "From the customer's own certificate, kept so the product can serve HTTPS", "The data folder", "File permissions (an uploaded .pfx passphrase is encrypted); disk encryption is the customer's", [occ("tls/certificate.ts", "export function saveUpload")]);

  const npmVersion = (name) => seen.npm.find((p) => p.name === name)?.version ?? "not found";
  const libs = [
    { type: "library", "bom-ref": "lib/node-crypto", name: `Node.js crypto and tls (OpenSSL ${seen.node.openssl})`, version: seen.node.node, description: "AES-GCM, HMAC, SHA-256, Ed25519, the random generator and TLS" },
    { type: "library", "bom-ref": "lib/argon2", name: "argon2", version: npmVersion("argon2"), description: "Argon2, compiled code, for password hashing" },
    { type: "library", "bom-ref": "lib/nodemailer", name: "nodemailer", version: npmVersion("nodemailer"), description: "The mail client; TLS to the mail server" },
  ];
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    serialNumber: `urn:uuid:${randomUUID()}`,
    version: 1,
    metadata: {
      timestamp: NOW,
      tools: { components: [{ type: "application", name: "make-boms.mjs", version: "1", description: "deploy/release/make-boms.mjs, from the source code and the shipped Node.js" }] },
      component: {
        type: "application", "bom-ref": APP_REF, name: PRODUCT, version: VERSION, supplier: { name: "Offset Security" },
        properties: [
          { name: "offset:source-commit", value: COMMIT },
          { name: "offset:image", value: seen.image },
          { name: "offset:scope", value: "Every use of cryptography in the product's own code, the application's and the updater's, the keys and secrets it handles, and the protocols it speaks. Cryptography inside other packages is named only as a library" },
          { name: "offset:observation", value: "Nothing is quantum-safe yet. The product does not encrypt the database or backups on disk" },
        ],
      },
    },
    components: [...libs, ...crypto],
  };
}

const app = look(args.app);
const updater = look(args.updater);
const docker = inImage(args.updater, "docker", "--version").match(/version ([\d.]+)/)?.[1] ?? "unknown";
const compose = inImage(args.updater, "docker", "compose", "version", "--short").trim().replace(/^v/, "");
const tools = [
  { type: "application", "bom-ref": `pkg:generic/docker-cli@${docker}`, name: "Docker CLI", version: docker, purl: `pkg:generic/docker-cli@${docker}`, licenses: [{ license: { id: "Apache-2.0" } }], properties: [{ name: "offset:layer", value: "copied from the docker:cli image, pinned by digest in the Dockerfile; a Go program with its own libraries, not listed here" }] },
  { type: "application", "bom-ref": `pkg:generic/docker-compose@${compose}`, name: "Docker Compose", version: compose, purl: `pkg:generic/docker-compose@${compose}`, licenses: [{ license: { id: "Apache-2.0" } }], properties: [{ name: "offset:layer", value: "copied from the docker:cli image, pinned by digest in the Dockerfile; a Go program with its own libraries, not listed here" }] },
];

mkdirSync(args.out, { recursive: true });
const files = {
  [`sbom-${SLUG}-${VERSION}.cdx.json`]: sbom(app, "application", "The application image: the product, its packages, Node.js and the Alpine base", []),
  [`sbom-${SLUG}-updater-${VERSION}.cdx.json`]: sbom(updater, "updater", "The updater image: the application image plus the Docker CLI and Compose, to install updates", tools),
  [`cbom-${SLUG}-${VERSION}.cdx.json`]: cbom(app),
};
for (const [name, bom] of Object.entries(files)) {
  writeFileSync(posix.join(args.out, name), JSON.stringify(bom, null, 2) + "\n");
  const vulns = bom.vulnerabilities ? `, ${bom.vulnerabilities.length} advisories` : "";
  console.log(`  wrote ${name}: ${bom.components.length} components${vulns}`);
}
