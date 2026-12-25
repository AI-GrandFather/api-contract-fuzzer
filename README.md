# api-contract-fuzzer

[![CI](https://github.com/AI-GrandFather/api-contract-fuzzer/actions/workflows/ci.yml/badge.svg)](https://github.com/AI-GrandFather/api-contract-fuzzer/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-blue)](./package.json)
[![npm](https://img.shields.io/npm/v/api-contract-fuzzer)](https://www.npmjs.com/package/api-contract-fuzzer)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](./LICENSE)

OpenAPI 3.0/3.1 **breaking-change detector**, **deterministic offline mock server**, and **live stateful API contract fuzzer** for Node.js 20+.

No `node_modules`. No Docker. No paid SaaS. Just one lightweight ESM package that catches API regressions in PRs, spins up schema-validating mocks offline, and fuzzes live HTTP endpoints with stateful CRUD chaining and SARIF 2.1.0 CI output.

![Terminal demo of api-contract-fuzzer](docs/demo.svg)

Run it without cloning or installing (Node.js 20 or newer):

```bash
npx api-contract-fuzzer diff petstore-v1.yaml petstore-v2.yaml
```

[What changed in the latest version](CHANGELOG.md)

## What It Does

1. **YAML & JSON OpenAPI Loader + `$ref` Resolver (`src/spec-loader.mjs`)**
   - Full YAML 1.2 (via [`yaml`](https://github.com/eemeli/yaml), the only runtime dependency) and JSON.
   - Handles very large specs: Stripe's 6.6 MB OpenAPI file validates in about a second.
   - Recursive JSON Pointer `$ref` resolution (`#/components/schemas/...`) with circular-reference protection.
2. **OpenAPI Breaking-Change Diff Engine (`src/diff.mjs`)**
   - Compares `old-spec` vs `new-spec` with direction-aware schema semantics (request tightening = breaking; response widening/removal = breaking).
   - Outputs CLI tables, JSON, or GitHub PR Markdown comments, and exits with code `1` on `--fail-on-breaking`.
3. **Deterministic Offline Mock Server (`src/mock-server.mjs`)**
   - Serves any OpenAPI 3.x spec instantly with CORS headers and seeded deterministic responses (`--seed 42`).
   - Actively validates incoming path/query/header params and JSON request bodies, returning real `400` validation errors when clients violate the contract.
4. **Live Stateful Contract Fuzzer (`src/fuzzer.mjs`)**
   - Discovers CRUD links automatically: `POST /pets` harvests the created `id` and injects it into `GET /pets/{petId}`, `PATCH /pets/{petId}`, and `DELETE /pets/{petId}`.
   - Fires valid requests plus adversarial fuzz payloads (missing required fields, type confusion, boundary numbers, null injection, invalid enums/formats, extra properties, SQLi/XSS probes, malformed JSON).
   - Flags `5xx` crashes, leaked stack traces, undocumented status codes, accepted invalid payloads, and response schema drift.
   - Exports **SARIF 2.1.0** for GitHub Code Scanning.

## Quick Start

Requires **Node.js 20+** and zero external packages:

```bash
git clone https://github.com/AI-GrandFather/api-contract-fuzzer.git
cd api-contract-fuzzer
npm test
```

### 1. Validate an OpenAPI Spec

```bash
node bin/api-fuzzer.mjs validate examples/petstore-v1.yaml
```

### 2. Detect Breaking Changes in CI / PRs

```bash
# Human-readable table
node bin/api-fuzzer.mjs diff examples/petstore-v1.yaml examples/petstore-v2.yaml

# GitHub PR Markdown comment + fail CI if breaking changes exist
node bin/api-fuzzer.mjs diff examples/petstore-v1.yaml examples/petstore-v2.yaml --markdown --fail-on-breaking
```

### 3. Start a Deterministic Offline Mock Server

```bash
node bin/api-fuzzer.mjs mock examples/petstore-v1.yaml --port 3898 --seed 42
```

Send a valid request:

```bash
curl http://127.0.0.1:3898/pets/77
```

Send an invalid request and watch it enforce the OpenAPI contract with a `400` error:

```bash
curl -i -X POST http://127.0.0.1:3898/pets \
  -H "content-type: application/json" \
  -d '{"name":"X","status":"invalid"}'
```

### 4. Fuzz a Live API & Export SARIF 2.1.0

```bash
node bin/api-fuzzer.mjs fuzz examples/petstore-v1.yaml \
  --base-url http://127.0.0.1:3898 \
  --seed 42 \
  --sarif results.sarif \
  --fail-on high
```

## Programmatic API

```js
import {
  loadSpecFile,
  diffSpecs,
  createMockServer,
  fuzzApi,
  toSarif,
} from "./src/index.mjs";

const { spec: v1 } = loadSpecFile("./examples/petstore-v1.yaml");
const { spec: v2 } = loadSpecFile("./examples/petstore-v2.yaml");

const diff = diffSpecs(v1, v2);
console.log(diff.summary); // { total, breaking, nonBreaking }

const mock = createMockServer(v1, { seed: 42 });
const { url } = await mock.start(0);
const report = await fuzzApi(v1, { baseUrl: url, seed: 42 });
const sarif = toSarif(report, "examples/petstore-v1.yaml");
await mock.stop();
```

## Project Structure

```text
api-contract-fuzzer/
├── bin/api-fuzzer.mjs       # CLI entrypoint (validate, diff, mock, fuzz)
├── src/
│   ├── spec-loader.mjs      # YAML/JSON loader, circular-safe $ref resolver
│   ├── schema-validator.mjs # Recursive JSON Schema / OpenAPI 3.0-3.1 validator
│   ├── diff.mjs             # Direction-aware OpenAPI breaking-change diff engine
│   ├── data-gen.mjs         # Seeded Mulberry32 valid-data & adversarial payload generator
│   ├── mock-server.mjs      # Deterministic CORS-enabled mock server with request validation
│   ├── fuzzer.mjs           # Live stateful CRUD contract fuzzer & SARIF 2.1.0 exporter
│   └── index.mjs            # Public ESM exports
├── examples/
│   ├── petstore-v1.yaml     # Baseline OpenAPI 3.0 spec
│   └── petstore-v2.yaml     # Evolved spec with breaking & additive changes
└── test/run.mjs             # End-to-end test suite (zero dependencies)
```

## License

MIT © 2026 [Mian Muhammad Athar](https://atharbuilds.com)
