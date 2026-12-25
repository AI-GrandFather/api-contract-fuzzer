import assert from "node:assert/strict";
import http from "node:http";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  parseYaml,
  resolveRefs,
  loadSpecFromString,
  loadSpecFile,
  validateOpenApiStructure,
  validateSchema,
  diffSpecs,
  formatDiffMarkdown,
  createRng,
  generateValidValue,
  generateAdversarialPayloads,
  createMockServer,
  fuzzApi,
  toSarif,
} from "../src/index.mjs";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const ROOT = resolve(__dirname, "..");
const BIN = join(ROOT, "bin", "api-fuzzer.mjs");
const V1_PATH = join(ROOT, "examples", "petstore-v1.yaml");
const V2_PATH = join(ROOT, "examples", "petstore-v2.yaml");

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// 1. YAML subset parser
test("YAML parser handles nested mappings, sequences, flow collections, comments, and block scalars", () => {
  const sample = `
# Header comment
openapi: 3.1.0
info:
  title: "Quoted: Title # not a comment"
  version: '1.2.3'
  description: |
    Line one
    Line two
  summary: >-
    Folded
    paragraph
flags: [true, false, null, 42, 3.14]
inlineObj: { key: "val", nested: [1, 2] }
items:
  - name: alpha
    count: 10
  - name: beta
    count: 20
`;
  const parsed = parseYaml(sample);
  assert.equal(parsed.openapi, "3.1.0");
  assert.equal(parsed.info.title, "Quoted: Title # not a comment");
  assert.equal(parsed.info.version, "1.2.3");
  assert.equal(parsed.info.description, "Line one\nLine two\n");
  assert.equal(parsed.info.summary, "Folded paragraph");
  assert.deepEqual(parsed.flags, [true, false, null, 42, 3.14]);
  assert.deepEqual(parsed.inlineObj, { key: "val", nested: [1, 2] });
  assert.equal(parsed.items.length, 2);
  assert.deepEqual(parsed.items[1], { name: "beta", count: 20 });
});

// 1b. YAML features found in real published specs
test("YAML loader keeps folded $refs, markdown headings in block text, and multi-line strings", () => {
  const doc = parseYaml([
    "a:", "  $ref: >-", "    #/components/schemas/Long",
    "b: |", "  # Heading", "  body", "c: first line", "  second line",
  ].join("\n"));
  assert.equal(doc.a.$ref, "#/components/schemas/Long");
  assert.equal(doc.b, "# Heading\nbody\n");
  assert.equal(doc.c, "first line second line");
});

// 1c. Densely cross-referenced schemas must not expand exponentially
test("Reference resolver stays fast on densely cyclic schemas", () => {
  const N = 40;
  const schemas = {};
  for (let i = 0; i < N; i++) {
    const properties = {};
    for (let k = 1; k <= 6; k++) properties[`p${k}`] = { $ref: `#/components/schemas/S${(i + k) % N}` };
    schemas[`S${i}`] = { type: "object", properties };
  }
  const started = Date.now();
  const { unresolvedRefs, circularRefs } = resolveRefs({ components: { schemas } });
  assert.equal(unresolvedRefs.length, 0);
  assert.ok(circularRefs.length > 0);
  assert.ok(Date.now() - started < 5000, "resolver took too long");
});

// 2. JSON & YAML loading + $ref resolution with circular-ref protection
test("Spec loader resolves JSON & YAML $refs and guards circular references without infinite loops", () => {
  const circularJson = JSON.stringify({
    openapi: "3.1.0",
    info: { title: "Tree API", version: "1.0.0" },
    paths: {
      "/nodes": {
        get: {
          responses: {
            "200": {
              description: "Root node",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/TreeNode" },
                },
              },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        TreeNode: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "string", format: "uuid" },
            parent: { $ref: "#/components/schemas/TreeNode" },
            children: {
              type: "array",
              items: { $ref: "#/components/schemas/TreeNode" },
            },
          },
        },
      },
    },
  });

  const loaded = loadSpecFromString(circularJson, { filename: "tree.json" });
  assert.equal(loaded.unresolvedRefs.length, 0);
  assert.ok(loaded.circularRefs.includes("#/components/schemas/TreeNode"));

  const validation = validateOpenApiStructure(loaded.spec, loaded);
  assert.equal(validation.valid, true);
  assert.equal(validation.stats.circularRefs, 1);

  // Ensure schema validator & data generator handle circular schema safely
  const rootSchema = loaded.spec.paths["/nodes"].get.responses["200"].content["application/json"].schema;
  const generated = generateValidValue(rootSchema, createRng(7));
  assert.ok(generated && typeof generated.id === "string");
  const check = validateSchema(generated, rootSchema);
  assert.equal(check.valid, true);
});

// 3. Recursive JSON Schema / OpenAPI 3.0-3.1 validator
test("Schema validator enforces types, formats, bounds, nullable, additionalProperties, and combinators", () => {
  const schema = {
    type: "object",
    additionalProperties: false,
    required: ["id", "email", "createdAt", "homepage", "score", "tags", "choice"],
    properties: {
      id: { type: "string", format: "uuid" },
      email: { type: "string", format: "email" },
      createdAt: { type: "string", format: "date-time" },
      homepage: { type: "string", format: "uri" },
      score: { type: "integer", minimum: 0, maximum: 100 },
      nickname: { type: ["string", "null"] },
      tags: { type: "array", minItems: 1, maxItems: 3, items: { type: "string", minLength: 2 } },
      choice: { oneOf: [{ type: "integer" }, { type: "string", enum: ["auto"] }] },
    },
  };

  const validObj = {
    id: "550e8400-e29b-41d4-a716-446655440000",
    email: "dev@atharbuilds.com",
    createdAt: "2026-12-25T12:00:00Z",
    homepage: "https://atharbuilds.com",
    score: 95,
    nickname: null,
    tags: ["api", "oss"],
    choice: "auto",
  };
  assert.equal(validateSchema(validObj, schema).valid, true);

  const badObj = {
    id: "not-a-uuid",
    email: "invalid-email",
    createdAt: "not-a-date",
    homepage: "not-a-uri",
    score: 150,
    tags: [],
    choice: true,
    extra: "forbidden",
  };
  const res = validateSchema(badObj, schema);
  assert.equal(res.valid, false);
  const keywords = new Set(res.errors.map((e) => e.keyword));
  assert.ok(keywords.has("format"));
  assert.ok(keywords.has("maximum"));
  assert.ok(keywords.has("minItems"));
  assert.ok(keywords.has("oneOf"));
  assert.ok(keywords.has("additionalProperties"));
});

// 4. Breaking-change diff engine on petstore v1 vs v2
test("Breaking-change diff engine detects breaking and additive changes between v1 and v2", () => {
  const v1 = loadSpecFile(V1_PATH).spec;
  const v2 = loadSpecFile(V2_PATH).spec;
  const diff = diffSpecs(v1, v2);

  assert.equal(diff.hasBreaking, true);
  assert.ok(diff.summary.breaking >= 7, `Expected >= 7 breaking changes, got ${diff.summary.breaking}`);
  assert.ok(diff.summary.nonBreaking >= 3, `Expected >= 3 non-breaking changes, got ${diff.summary.nonBreaking}`);

  const breakingCodes = new Set(diff.breaking.map((c) => c.code));
  assert.ok(breakingCodes.has("endpoint-removed"), "Should detect removed /legacy/stats");
  assert.ok(breakingCodes.has("request-property-required-added"), "Should detect newly required species field");
  assert.ok(breakingCodes.has("request-enum-narrowed"), "Should detect narrowed query status enum");
  assert.ok(breakingCodes.has("request-constraint-tightened"), "Should detect tightened limit/maxLength");
  assert.ok(breakingCodes.has("response-property-removed"), "Should detect removed ownerEmail in response");
  assert.ok(breakingCodes.has("response-type-changed"), "Should detect id integer->string change");
  assert.ok(breakingCodes.has("response-enum-widened"), "Should detect widened response status enum");

  const additiveCodes = new Set(diff.nonBreaking.map((c) => c.code));
  assert.ok(additiveCodes.has("endpoint-added"), "Should detect added /health");
  assert.ok(additiveCodes.has("param-optional-added"), "Should detect added optional breed param");
  assert.ok(additiveCodes.has("response-property-added"), "Should detect added microchipId property");

  const md = formatDiffMarkdown(diff);
  assert.ok(md.includes("BREAKING CHANGES DETECTED"));
  assert.ok(md.includes("| **BREAKING** |"));
});

// 5. Deterministic data generator & adversarial payload generator
test("Data generator is deterministic for a given seed and produces targeted adversarial payloads", () => {
  const v1 = loadSpecFile(V1_PATH).spec;
  const newPetSchema = v1.components.schemas.NewPet;

  const sampleA = generateValidValue(newPetSchema, createRng(42), { direction: "request" });
  const sampleB = generateValidValue(newPetSchema, createRng(42), { direction: "request" });
  assert.deepEqual(sampleA, sampleB);
  assert.equal(validateSchema(sampleA, newPetSchema, { direction: "request" }).valid, true);

  const adv = generateAdversarialPayloads(newPetSchema, createRng(42));
  const categories = new Set(adv.map((c) => c.category));
  assert.ok(categories.has("malformed-json"));
  assert.ok(categories.has("missing-required"));
  assert.ok(categories.has("type-confusion"));
  assert.ok(categories.has("null-injection"));
  assert.ok(categories.has("invalid-enum"));
  assert.ok(categories.has("extra-properties"));
});

// 6. Deterministic Offline Mock Server
test("Mock server routes templates, returns deterministic schema-valid responses, and rejects invalid requests with 400", async () => {
  const v1 = loadSpecFile(V1_PATH).spec;
  const mock = createMockServer(v1, { seed: 42 });
  const { url } = await mock.start(0, "127.0.0.1");

  try {
    // Valid GET /pets/{petId}
    const r1 = await fetch(`${url}/pets/77`);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get("access-control-allow-origin"), "*");
    const body1 = await r1.json();
    assert.equal(body1.id, 77);
    assert.equal(validateSchema(body1, v1.components.schemas.Pet).valid, true);

    // Determinism check: identical request -> identical response
    const r2 = await fetch(`${url}/pets/77`);
    assert.deepEqual(await r2.json(), body1);

    // Invalid path param (non-integer) -> 400
    const badPath = await fetch(`${url}/pets/abc`);
    assert.equal(badPath.status, 400);

    // Invalid POST /pets (missing required field + bad email) -> 400
    const badPost = await fetch(`${url}/pets`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "X", status: "unknown" }),
    });
    assert.equal(badPost.status, 400);
    const errJson = await badPost.json();
    assert.ok(Array.isArray(errJson.details) && errJson.details.length >= 2);

    // Valid POST /pets -> 201 echoing submitted fields
    const goodPost = await fetch(`${url}/pets`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Bolt", status: "available", ownerEmail: "owner@example.com" }),
    });
    assert.equal(goodPost.status, 201);
    const created = await goodPost.json();
    assert.equal(created.name, "Bolt");
    assert.equal(validateSchema(created, v1.components.schemas.Pet).valid, true);
  } finally {
    await mock.stop();
  }
});

// 7. Live Contract & Stateful CRUD Fuzzer against intentionally buggy local API server
test("Live fuzzer chains POST->GET->PATCH->DELETE and catches 500 crashes, stack leaks, and schema drift", async () => {
  const v1 = loadSpecFile(V1_PATH).spec;
  const store = new Map();
  let nextId = 500;
  const seenCrudSteps = [];

  // Intentionally buggy HTTP API server
  const buggyServer = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");

    // Bug 1: /legacy/stats returns wrong type for totalPets (string instead of integer) + extra undocumented field
    if (req.method === "GET" && u.pathname === "/legacy/stats") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ totalPets: "forty-two" }));
      return;
    }

    if (req.method === "GET" && u.pathname === "/pets") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([...store.values()]));
      return;
    }

    if (req.method === "POST" && u.pathname === "/pets") {
      let body;
      try {
        body = JSON.parse(raw);
      } catch (err) {
        // Bug 2: Crash with 500 + stack trace leak on malformed JSON!
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(`SyntaxError: Unexpected token\n    at Object.parse (server.mjs:42:11)`);
        return;
      }

      if (!body.name || typeof body.name !== "string" || !body.status || !body.ownerEmail) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid pet" }));
        return;
      }

      const id = nextId++;
      const pet = {
        id,
        name: body.name,
        status: body.status,
        ownerEmail: body.ownerEmail,
        tag: body.tag ?? null,
        createdAt: "2026-12-25T10:00:00Z",
        // Bug 3: Undocumented extra property when Pet has additionalProperties: false
        internalDebugSecret: "leaked-field",
      };
      store.set(id, pet);
      seenCrudSteps.push(`POST:${id}`);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify(pet));
      return;
    }

    const match = u.pathname.match(/^\/pets\/([^/]+)$/);
    if (match) {
      const id = Number(match[1]);
      if (!Number.isInteger(id)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Bad petId" }));
        return;
      }
      if (!store.has(id)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }
      if (req.method === "GET") {
        seenCrudSteps.push(`GET:${id}`);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(store.get(id)));
        return;
      }
      if (req.method === "PATCH") {
        let patch;
        try {
          patch = JSON.parse(raw);
        } catch {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Bad JSON" }));
          return;
        }
        seenCrudSteps.push(`PATCH:${id}`);
        const updated = { ...store.get(id), ...patch };
        store.set(id, updated);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(updated));
        return;
      }
      if (req.method === "DELETE") {
        seenCrudSteps.push(`DELETE:${id}`);
        store.delete(id);
        res.writeHead(204);
        res.end();
        return;
      }
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  await new Promise((resolveListen) => buggyServer.listen(0, "127.0.0.1", resolveListen));
  const port = buggyServer.address().port;

  try {
    const report = await fuzzApi(v1, {
      baseUrl: `http://127.0.0.1:${port}`,
      seed: 42,
      stateful: true,
      includeAdversarial: true,
    });

    // Verify stateful POST -> GET -> PATCH -> DELETE chaining used the live created ID 500
    assert.ok(seenCrudSteps.includes("POST:500"), "Fuzzer should POST and create pet 500");
    assert.ok(seenCrudSteps.includes("GET:500"), "Fuzzer should chain harvested ID 500 into GET /pets/{petId}");
    assert.ok(seenCrudSteps.includes("PATCH:500"), "Fuzzer should chain harvested ID 500 into PATCH /pets/{petId}");
    assert.ok(seenCrudSteps.includes("DELETE:500"), "Fuzzer should chain harvested ID 500 into DELETE /pets/{petId}");
    assert.ok(report.statefulChains.length >= 4);

    // Verify findings caught all intentional bugs
    const ruleIds = new Set(report.findings.map((f) => f.ruleId));
    assert.ok(ruleIds.has("server-crash-5xx"), "Should catch 500 crash");
    assert.ok(ruleIds.has("stack-trace-leak"), "Should catch stack trace leak");
    assert.ok(ruleIds.has("response-schema-violation"), "Should catch wrong type & additionalProperties drift");

    const schemaMsgs = report.findings
      .filter((f) => f.ruleId === "response-schema-violation")
      .map((f) => f.message)
      .join("\n");
    assert.ok(schemaMsgs.includes("internalDebugSecret"), "Should flag undocumented extra property");
    assert.ok(schemaMsgs.includes("totalPets"), "Should flag wrong type on totalPets");

    // Verify SARIF 2.1.0 output structure
    const sarif = toSarif(report, "examples/petstore-v1.yaml");
    assert.equal(sarif.version, "2.1.0");
    assert.equal(sarif.runs[0].tool.driver.name, "api-contract-fuzzer");
    assert.equal(sarif.runs[0].results.length, report.findings.length);
  } finally {
    buggyServer.closeAllConnections?.();
    await new Promise((resolveClose) => buggyServer.close(resolveClose));
  }
});

// 8. Live fuzzer passes cleanly with 0 findings against our own Mock Server
test("Live fuzzer reports 0 high-severity findings when run against our compliant Mock Server", async () => {
  const v1 = loadSpecFile(V1_PATH).spec;
  const mock = createMockServer(v1, { seed: 99 });
  const { url } = await mock.start(0, "127.0.0.1");

  try {
    const report = await fuzzApi(v1, { baseUrl: url, seed: 99 });
    assert.equal(report.summary.high, 0, `Expected 0 high findings on compliant mock, got: ${JSON.stringify(report.findings)}`);
    assert.ok(report.totalRequests > 15);
  } finally {
    await mock.stop();
  }
});

// 9. CLI end-to-end tests & exit codes (validate, diff --fail-on-breaking, fuzz --sarif)
test("CLI validate, diff --fail-on-breaking, and fuzz --sarif return accurate output and exit codes", async () => {
  // validate
  const valOut = execFileSync(process.execPath, [BIN, "validate", V1_PATH], { encoding: "utf8" });
  assert.ok(valOut.includes("VALID"));

  // diff without --fail-on-breaking -> exit 0
  const diffOut = execFileSync(process.execPath, [BIN, "diff", V1_PATH, V2_PATH, "--markdown"], { encoding: "utf8" });
  assert.ok(diffOut.includes("BREAKING CHANGES DETECTED"));

  // diff with --fail-on-breaking -> exit 1
  let failedAsExpected = false;
  try {
    execFileSync(process.execPath, [BIN, "diff", V1_PATH, V2_PATH, "--fail-on-breaking"], { encoding: "utf8" });
  } catch (err) {
    assert.equal(err.status, 1);
    failedAsExpected = true;
  }
  assert.equal(failedAsExpected, true);

  // fuzz CLI against mock server + SARIF export
  const v1 = loadSpecFile(V1_PATH).spec;
  const mock = createMockServer(v1, { seed: 7 });
  const { url } = await mock.start(0, "127.0.0.1");
  const sarifPath = join(tmpdir(), `api-fuzzer-test-${Date.now()}.sarif`);

  try {
    const { stdout: fuzzOut } = await execFileAsync(
      process.execPath,
      [BIN, "fuzz", V1_PATH, "--base-url", url, "--seed", "7", "--sarif", sarifPath, "--fail-on", "high"],
      { encoding: "utf8" }
    );
    assert.ok(fuzzOut.includes("API Contract Fuzz Report"));
    assert.equal(existsSync(sarifPath), true);
    const sarifJson = JSON.parse(readFileSync(sarifPath, "utf8"));
    assert.equal(sarifJson.version, "2.1.0");
  } finally {
    await mock.stop();
    if (existsSync(sarifPath)) rmSync(sarifPath);
  }
});

// Runner
let passed = 0;
let failed = 0;
for (const t of tests) {
  try {
    await t.fn();
    console.log(`  PASS  ${t.name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL  ${t.name}`);
    console.error(err);
    failed++;
  }
}

console.log(`\nResults: ${passed}/${tests.length} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
