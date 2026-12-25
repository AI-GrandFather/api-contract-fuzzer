// Live OpenAPI Contract & Stateful CRUD Sequence Fuzzer + SARIF 2.1.0 exporter.
import { HTTP_METHODS } from "./yaml-subset.mjs";
import { validateSchema } from "./schema-validator.mjs";
import { createRng, generateValidValue, generateAdversarialPayloads } from "./data-gen.mjs";

const STACK_TRACE_PATTERNS = [
  /\bat\s+[\w$.<>]+\s+\([^)]+:\d+:\d+\)/,
  /\b(TypeError|ReferenceError|SyntaxError|RangeError):\s+/,
  /Traceback \(most recent call last\):/,
  /SQLITE_ERROR|PG::|OperationalError|NullPointerException/,
];

const METHOD_ORDER = { post: 1, get: 2, put: 3, patch: 4, delete: 5, head: 6, options: 7 };

function extractResourceKey(pathTemplate) {
  const segments = pathTemplate.split("/").filter(Boolean);
  const firstStatic = segments.find((s) => !s.startsWith("{"));
  return firstStatic ? firstStatic.toLowerCase() : "root";
}

function extractPathParams(pathTemplate) {
  return [...pathTemplate.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
}

function collectOperations(spec) {
  const ops = [];
  for (const [pathTemplate, pathItem] of Object.entries(spec.paths || {})) {
    if (!pathItem || typeof pathItem !== "object") continue;
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method];
      if (!operation) continue;
      const parameters = [
        ...(Array.isArray(pathItem.parameters) ? pathItem.parameters : []),
        ...(Array.isArray(operation.parameters) ? operation.parameters : []),
      ];
      ops.push({
        method: method.toUpperCase(),
        methodLower: method,
        pathTemplate,
        resource: extractResourceKey(pathTemplate),
        pathParamNames: extractPathParams(pathTemplate),
        operation,
        parameters,
      });
    }
  }

  // Order operations for stateful CRUD chaining:
  // Group by resource, then POST (collection) -> GET (collection) -> GET (item) -> PUT/PATCH (item) -> DELETE (item)
  ops.sort((a, b) => {
    if (a.resource !== b.resource) return a.resource.localeCompare(b.resource);
    const aOrder = METHOD_ORDER[a.methodLower] ?? 9;
    const bOrder = METHOD_ORDER[b.methodLower] ?? 9;
    if (aOrder !== bOrder) return aOrder - bOrder;
    return a.pathParamNames.length - b.pathParamNames.length;
  });

  return ops;
}

function findMatchingResponseSpec(responses = {}, statusCode) {
  const codeStr = String(statusCode);
  if (responses[codeStr]) return { matchedKey: codeStr, spec: responses[codeStr] };
  const wildcard = `${codeStr[0]}XX`;
  if (responses[wildcard]) return { matchedKey: wildcard, spec: responses[wildcard] };
  if (responses.default) return { matchedKey: "default", spec: responses.default };
  return null;
}

function harvestIds(resource, body, statePool) {
  if (!body || typeof body !== "object") return [];
  const harvested = [];
  const target = Array.isArray(body) ? body[0] : body;
  if (!target || typeof target !== "object") return [];

  for (const [k, v] of Object.entries(target)) {
    if (v === null || v === undefined || typeof v === "object") continue;
    const lower = k.toLowerCase();
    if (lower === "id" || lower.endsWith("id") || lower === "uuid") {
      if (!statePool.byResource.has(resource)) statePool.byResource.set(resource, new Map());
      statePool.byResource.get(resource).set(lower, v);
      statePool.global.set(lower, v);
      harvested.push({ resource, key: k, value: v });
    }
  }
  return harvested;
}

function lookupStateValue(resource, paramName, statePool) {
  const lower = paramName.toLowerCase();
  const resMap = statePool.byResource.get(resource);
  if (resMap) {
    if (resMap.has(lower)) return resMap.get(lower);
    if (lower.endsWith("id") && resMap.has("id")) return resMap.get("id");
  }
  if (statePool.global.has(lower)) return statePool.global.get(lower);
  return undefined;
}

function buildRequestUrl(baseUrl, op, rng, statePool, useState = true) {
  let resolvedPath = op.pathTemplate;
  const usedStateParams = [];

  for (const paramName of op.pathParamNames) {
    const paramSpec = op.parameters.find((p) => p.in === "path" && p.name === paramName);
    let val;
    if (useState) {
      val = lookupStateValue(op.resource, paramName, statePool);
      if (val !== undefined) usedStateParams.push({ param: paramName, value: val });
    }
    if (val === undefined) {
      val = generateValidValue(paramSpec?.schema || { type: "string" }, rng, { fieldName: paramName });
    }
    resolvedPath = resolvedPath.replace(`{${paramName}}`, encodeURIComponent(String(val)));
  }

  const cleanBase = baseUrl.replace(/\/+$/, "");
  const url = new URL(cleanBase + resolvedPath);

  for (const param of op.parameters) {
    if (param.in !== "query") continue;
    if (param.required || rng.bool()) {
      const val = generateValidValue(param.schema || { type: "string" }, rng, { fieldName: param.name });
      if (val !== undefined) url.searchParams.set(param.name, String(val));
    }
  }

  return { url: url.toString(), resolvedPath, usedStateParams };
}

async function sendProbe({ url, method, headers, body, rawBody, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = performance.now();

  try {
    const reqHeaders = { accept: "application/json", ...headers };
    let payload;
    if (rawBody !== undefined) {
      payload = rawBody;
      reqHeaders["content-type"] = "application/json";
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      reqHeaders["content-type"] = "application/json";
    }

    const res = await fetch(url, {
      method,
      headers: reqHeaders,
      body: payload,
      signal: controller.signal,
    });
    const text = await res.text();
    const durationMs = Math.round((performance.now() - started) * 100) / 100;
    return {
      ok: true,
      status: res.status,
      contentType: res.headers.get("content-type") || "",
      text,
      durationMs,
    };
  } catch (err) {
    const durationMs = Math.round((performance.now() - started) * 100) / 100;
    return {
      ok: false,
      error: err.name === "AbortError" ? `Request timed out after ${timeoutMs}ms` : err.message,
      durationMs,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fuzz a live HTTP API against an OpenAPI 3.0/3.1 contract.
 */
export async function fuzzApi(spec, options = {}) {
  const baseUrl = options.baseUrl;
  if (!baseUrl) throw new Error("fuzzApi requires options.baseUrl");

  const seed = Number(options.seed ?? 42);
  const timeoutMs = Number(options.timeoutMs ?? 5000);
  const extraHeaders = options.headers ?? {};
  const includeAdversarial = options.includeAdversarial ?? true;
  const stateful = options.stateful ?? true;

  const rng = createRng(seed);
  const operations = collectOperations(spec);
  const statePool = { byResource: new Map(), global: new Map() };

  const findings = [];
  const statefulChains = [];
  let totalRequests = 0;

  function recordFinding(finding) {
    findings.push(finding);
  }

  function inspectResponse(op, probeCase, res, resolvedPath) {
    const endpoint = `${op.method} ${op.pathTemplate}`;

    if (!res.ok) {
      recordFinding({
        ruleId: "network-error",
        severity: "high",
        endpoint,
        method: op.method,
        path: op.pathTemplate,
        resolvedPath,
        caseName: probeCase.name,
        status: null,
        message: `Network failure during '${probeCase.name}': ${res.error}`,
      });
      return null;
    }

    // 1. 5xx Server Crash
    if (res.status >= 500) {
      recordFinding({
        ruleId: "server-crash-5xx",
        severity: "high",
        endpoint,
        method: op.method,
        path: op.pathTemplate,
        resolvedPath,
        caseName: probeCase.name,
        status: res.status,
        message: `Server crashed with HTTP ${res.status} on '${probeCase.name}' (${probeCase.description})`,
      });
    }

    // 2. Stack trace / internal error leak
    for (const re of STACK_TRACE_PATTERNS) {
      if (re.test(res.text)) {
        recordFinding({
          ruleId: "stack-trace-leak",
          severity: "high",
          endpoint,
          method: op.method,
          path: op.pathTemplate,
          resolvedPath,
          caseName: probeCase.name,
          status: res.status,
          message: `Response leaked internal stack trace or DB error signature on '${probeCase.name}'`,
        });
        break;
      }
    }

    // 3. Adversarial input unexpectedly accepted with 2xx
    if (probeCase.isAdversarial && probeCase.expectRejection && res.status >= 200 && res.status < 300) {
      recordFinding({
        ruleId: "adversarial-accepted",
        severity: "medium",
        endpoint,
        method: op.method,
        path: op.pathTemplate,
        resolvedPath,
        caseName: probeCase.name,
        status: res.status,
        message: `Server accepted invalid adversarial payload '${probeCase.name}' with HTTP ${res.status} (${probeCase.description})`,
      });
    }

    // 4. Undocumented status code
    const matched = findMatchingResponseSpec(op.operation.responses, res.status);
    if (!matched && res.status < 500) {
      recordFinding({
        ruleId: "undocumented-status",
        severity: "medium",
        endpoint,
        method: op.method,
        path: op.pathTemplate,
        resolvedPath,
        caseName: probeCase.name,
        status: res.status,
        message: `HTTP ${res.status} is not documented in OpenAPI responses for ${endpoint}`,
      });
    }

    // 5. Parse & validate JSON body against response schema
    let parsedJson = null;
    const expectedJsonSchema = matched?.spec?.content?.["application/json"]?.schema;
    if (expectedJsonSchema && res.status !== 204) {
      if (!res.text.trim()) {
        recordFinding({
          ruleId: "invalid-json-response",
          severity: "high",
          endpoint,
          method: op.method,
          path: op.pathTemplate,
          resolvedPath,
          caseName: probeCase.name,
          status: res.status,
          message: `Expected JSON response body for HTTP ${res.status}, but received empty body`,
        });
        return null;
      }
      try {
        parsedJson = JSON.parse(res.text);
      } catch (err) {
        recordFinding({
          ruleId: "invalid-json-response",
          severity: "high",
          endpoint,
          method: op.method,
          path: op.pathTemplate,
          resolvedPath,
          caseName: probeCase.name,
          status: res.status,
          message: `Invalid JSON in HTTP ${res.status} response: ${err.message}`,
        });
        return null;
      }

      const check = validateSchema(parsedJson, expectedJsonSchema, { direction: "response" });
      if (!check.valid) {
        for (const err of check.errors.slice(0, 5)) {
          const isHigh = err.keyword === "type" || err.keyword === "required";
          recordFinding({
            ruleId: "response-schema-violation",
            severity: isHigh ? "high" : "medium",
            endpoint,
            method: op.method,
            path: op.pathTemplate,
            resolvedPath,
            caseName: probeCase.name,
            status: res.status,
            message: `Response schema violation at ${err.path} (${err.keyword}): ${err.message}`,
          });
        }
      }
    } else if (res.contentType.includes("application/json") && res.text.trim()) {
      try {
        parsedJson = JSON.parse(res.text);
      } catch {
        // Ignore
      }
    }

    return parsedJson;
  }

  for (const op of operations) {
    const reqHeaders = { ...extraHeaders };
    for (const p of op.parameters) {
      if (p.in === "header" && p.required) {
        reqHeaders[p.name] = String(generateValidValue(p.schema || { type: "string" }, rng, { fieldName: p.name }));
      }
    }

    const reqBodySchema = op.operation.requestBody?.content?.["application/json"]?.schema;

    // Step A: Valid contract probe (participates in stateful CRUD chaining!)
    const { url, resolvedPath, usedStateParams } = buildRequestUrl(baseUrl, op, rng, statePool, stateful);
    const validBody = reqBodySchema ? generateValidValue(reqBodySchema, rng, { direction: "request" }) : undefined;

    totalRequests++;
    const validRes = await sendProbe({
      url,
      method: op.method,
      headers: reqHeaders,
      body: validBody,
      timeoutMs,
    });

    const validJson = inspectResponse(
      op,
      { name: "valid-contract", description: "Schema-conformant request", isAdversarial: false, expectRejection: false },
      validRes,
      resolvedPath
    );

    if (stateful && validRes.ok && validRes.status >= 200 && validRes.status < 300) {
      if (usedStateParams.length > 0) {
        statefulChains.push({
          step: `${op.method} ${resolvedPath}`,
          template: `${op.method} ${op.pathTemplate}`,
          usedParams: usedStateParams,
          status: validRes.status,
        });
      }
      if (op.method === "POST" && validJson) {
        const harvested = harvestIds(op.resource, validJson, statePool);
        if (harvested.length > 0) {
          statefulChains.push({
            step: `${op.method} ${resolvedPath}`,
            template: `${op.method} ${op.pathTemplate}`,
            harvested,
            status: validRes.status,
          });
        }
      }
    }

    // Step B: Adversarial fuzz probes
    if (includeAdversarial) {
      if (reqBodySchema) {
        const payloads = generateAdversarialPayloads(reqBodySchema, rng);
        for (const pCase of payloads) {
          const advTarget = buildRequestUrl(baseUrl, op, rng, statePool, stateful);
          totalRequests++;
          const advRes = await sendProbe({
            url: advTarget.url,
            method: op.method,
            headers: reqHeaders,
            body: pCase.body,
            rawBody: pCase.rawBody,
            timeoutMs,
          });
          inspectResponse(
            op,
            { ...pCase, isAdversarial: true },
            advRes,
            advTarget.resolvedPath
          );
        }
      }

      // Adversarial path/query parameter probes (negative IDs, type confusion)
      for (const param of op.parameters) {
        if (param.in === "path" && param.schema && (param.schema.type === "integer" || param.schema.format === "uuid")) {
          const badVal = param.schema.type === "integer" ? "not-an-integer" : "not-a-uuid";
          const badPath = op.pathTemplate.replace(`{${param.name}}`, badVal);
          const badUrl = baseUrl.replace(/\/+$/, "") + badPath;
          totalRequests++;
          const advRes = await sendProbe({
            url: badUrl,
            method: op.method,
            headers: reqHeaders,
            timeoutMs,
          });
          inspectResponse(
            op,
            {
              name: `invalid-path-param:${param.name}`,
              description: `Invalid ${param.schema.type || param.schema.format} path param '${badVal}'`,
              isAdversarial: true,
              expectRejection: true,
            },
            advRes,
            badPath
          );
        }
      }
    }
  }

  const counts = {
    high: findings.filter((f) => f.severity === "high").length,
    medium: findings.filter((f) => f.severity === "medium").length,
    low: findings.filter((f) => f.severity === "low").length,
  };

  return {
    baseUrl,
    seed,
    operationsTested: operations.length,
    totalRequests,
    statefulChains,
    summary: {
      totalFindings: findings.length,
      ...counts,
    },
    findings,
  };
}

const SARIF_RULES = [
  { id: "server-crash-5xx", name: "ServerCrash5xx", shortDescription: { text: "Endpoint returned an HTTP 5xx server crash" }, defaultConfiguration: { level: "error" } },
  { id: "stack-trace-leak", name: "StackTraceLeak", shortDescription: { text: "Response body leaked an internal stack trace or database error" }, defaultConfiguration: { level: "error" } },
  { id: "response-schema-violation", name: "ResponseSchemaViolation", shortDescription: { text: "Live response body violated OpenAPI response schema" }, defaultConfiguration: { level: "error" } },
  { id: "invalid-json-response", name: "InvalidJsonResponse", shortDescription: { text: "Endpoint declared JSON response but returned invalid JSON" }, defaultConfiguration: { level: "error" } },
  { id: "undocumented-status", name: "UndocumentedStatus", shortDescription: { text: "Endpoint returned an HTTP status code missing from OpenAPI spec" }, defaultConfiguration: { level: "warning" } },
  { id: "adversarial-accepted", name: "AdversarialAccepted", shortDescription: { text: "Endpoint accepted an invalid adversarial payload with HTTP 2xx" }, defaultConfiguration: { level: "warning" } },
  { id: "network-error", name: "NetworkError", shortDescription: { text: "Request failed due to network error or timeout" }, defaultConfiguration: { level: "error" } },
];

/**
 * Convert a fuzzApi() report into SARIF 2.1.0 JSON for GitHub Code Scanning.
 */
export function toSarif(report, specPath = "openapi.yaml") {
  const levelMap = { high: "error", medium: "warning", low: "note" };
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "api-contract-fuzzer",
            version: "1.0.0",
            informationUri: "https://github.com/AI-GrandFather/api-contract-fuzzer",
            rules: SARIF_RULES,
          },
        },
        results: report.findings.map((f) => ({
          ruleId: f.ruleId,
          level: levelMap[f.severity] || "warning",
          message: { text: `[${f.endpoint}] ${f.message}` },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: specPath },
                region: { startLine: 1 },
              },
              logicalLocations: [
                {
                  name: f.endpoint,
                  kind: "function",
                },
              ],
            },
          ],
          properties: {
            caseName: f.caseName,
            httpStatus: f.status,
            resolvedPath: f.resolvedPath,
            severity: f.severity,
          },
        })),
      },
    ],
  };
}

export function formatFuzzText(report) {
  const lines = [];
  lines.push(`API Contract Fuzz Report (${report.baseUrl}, seed=${report.seed})`);
  lines.push(`Operations: ${report.operationsTested} | Requests: ${report.totalRequests} | Stateful links: ${report.statefulChains.length}`);
  lines.push(`Findings: ${report.summary.totalFindings} total (${report.summary.high} high, ${report.summary.medium} medium, ${report.summary.low} low)`);
  lines.push("");

  if (report.statefulChains.length > 0) {
    lines.push("Stateful CRUD Chain:");
    for (const step of report.statefulChains) {
      if (step.harvested) {
        const vals = step.harvested.map((h) => `${h.key}=${h.value}`).join(", ");
        lines.push(`  + ${step.step} -> HTTP ${step.status} (harvested ${vals})`);
      } else {
        const vals = step.usedParams.map((p) => `${p.param}=${p.value}`).join(", ");
        lines.push(`  > ${step.step} -> HTTP ${step.status} (injected ${vals})`);
      }
    }
    lines.push("");
  }

  if (report.findings.length === 0) {
    lines.push("No contract violations or crashes detected.");
    return lines.join("\n");
  }

  for (const f of report.findings) {
    lines.push(`[${f.severity.toUpperCase()}] ${f.ruleId} | ${f.endpoint} (${f.caseName})`);
    lines.push(`  ${f.message}`);
  }
  return lines.join("\n");
}
