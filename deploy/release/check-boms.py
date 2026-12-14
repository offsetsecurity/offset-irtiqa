#!/usr/bin/env python3
"""Checks SBOM and CBOM files against the official CycloneDX 1.6 schema.

    python3 deploy/release/check-boms.py dist/boms/*.cdx.json

The schema files are fetched from the CycloneDX specification, at the commit
of its 1.6.2 tag, and each is checked against the SHA-256 written here, so a
changed file stops the check instead of quietly checking against something
else. Needs jsonschema 4.18 or later.

A file that is valid but nearly empty would also pass the schema, so each
must also hold what a real build holds: packages and Alpine for an SBOM, the
algorithms for a CBOM.
"""
import hashlib, json, sys, urllib.request

from jsonschema import Draft7Validator
from referencing import Registry, Resource

BASE = "https://raw.githubusercontent.com/CycloneDX/specification/e833d732337dd33aceb45ff1991f896796f1e5e7/schema/"
FILES = {
    "bom-1.6.schema.json": "18f57f7482593bad9f21b4feed09084640cbeff419d62ad5090c5ceccca5b37d",
    "jsf-0.82.schema.json": "8bae002c25e723db7ee1f26afde680ae1a2b1a8f6b4b4b0fd65dc3becb090aae",
    "spdx.schema.json": "c41917196639055e9f9670811bac23ef777732144f3ff5a2f39686f61580dbe6",
}

schemas = {}
for name, want in FILES.items():
    body = urllib.request.urlopen(BASE + name, timeout=60).read()
    got = hashlib.sha256(body).hexdigest()
    if got != want:
        sys.exit(f"{name} is not the file this check was written for (sha256 {got})")
    schemas[name] = json.loads(body)

registry = Registry()
for name, schema in schemas.items():
    resource = Resource.from_contents(schema)
    registry = registry.with_resource(name, resource)
    if "$id" in schema:
        registry = registry.with_resource(schema["$id"], resource)
validator = Draft7Validator(schemas["bom-1.6.schema.json"], registry=registry)

failed = False
for path in sys.argv[1:]:
    bom = json.load(open(path, encoding="utf-8"))
    errors = sorted(validator.iter_errors(bom), key=lambda e: list(e.path))
    for e in errors[:10]:
        print(f"{path}: {'/'.join(map(str, e.path))}: {e.message[:300]}")
    parts = bom.get("components", [])
    if "cbom-" in path:
        algorithms = sum(1 for c in parts if c.get("cryptoProperties", {}).get("assetType") == "algorithm")
        short = algorithms < 5 and f"only {algorithms} algorithms"
        summary = f"{len(parts)} components, {algorithms} algorithms"
    else:
        npm = sum(1 for c in parts if c.get("purl", "").startswith("pkg:npm/"))
        apk = sum(1 for c in parts if c.get("purl", "").startswith("pkg:apk/"))
        short = (npm < 50 or apk < 5) and f"only {npm} npm and {apk} Alpine packages"
        summary = f"{len(parts)} components ({npm} npm, {apk} Alpine), {len(bom.get('vulnerabilities', []))} advisories"
    if errors or short:
        failed = True
        print(f"FAIL {path}: {len(errors)} schema errors{'; ' + short if short else ''}")
    else:
        print(f"ok   {path}: valid CycloneDX 1.6, {summary}")
if not sys.argv[1:]:
    sys.exit("No files given")
sys.exit(1 if failed else 0)
