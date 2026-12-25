// Deterministic Offline OpenAPI Mock Server with live request validation and CORS.
import http from "node:http";
import { HTTP_METHODS } from "./spec-loader.mjs";
import { validateSchema, coerceParameterValue } from "./schema-validator.mjs";
import { createRng, generateValidValue, hashString } from "./data-gen.mjs";

function compileRoute(pathTemplate) {
  const paramNames = [];
  const segments = pathTemplate.split("/").filter(Boolean);
  let staticWeight = 0;

  const regexParts = segments.map((seg) => {
    const m = seg.match(/^\{([^}]+)\}$/);
    if (m) {
      paramNames.push(m[1]);
      return "([^/]+)";
    }
    staticWeight += 10;
    return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  });

  const regex = new RegExp(`^/${regexParts.join("/")}/?$`);
  return { pathTemplate, regex, paramNames, staticWeight, segmentCount: segments.length };
}

function buildRoutes(spec) {
  const routes = [];
  for (const [pathTemplate, pathItem] of Object.entries(spec.paths || {})) {
    if (!pathItem || typeof pathItem !== "object") continue;
    const compiled = compileRoute(pathTemplate);
    const methods = {};
    for (const method of HTTP_METHODS) {
      if (pathItem[method]) {
        methods[method.toUpperCase()] = {
          operation: pathItem[method],
          parameters: [
            ...(Array.isArray(pathItem.parameters) ? pathItem.parameters : []),
            ...(Array.isArray(pathItem[method].parameters) ? pathItem[method].parameters : []),
          ],
        };
      }
    }
    routes.push({ ...compiled, methods });
  }

  // Sort static routes ahead of parameterized routes
  routes.sort((a, b) => b.staticWeight - a.staticWeight || b.segmentCount - a.segmentCount);
  return routes;
}

function pickSuccessResponse(responses = {}) {
  const codes = Object.keys(responses);
  const preferred = ["200", "201", "202", "204", "2XX", "default"];
  for (const p of preferred) {
    if (responses[p]) {
      const numeric = /^\d{3}$/.test(p) ? Number(p) : 200;
      return { statusCode: numeric, response: responses[p] };
    }
  }
  const first2xx = codes.find((c) => c.startsWith("2"));
  if (first2xx) return { statusCode: Number(first2xx), response: responses[first2xx] };
  return { statusCode: 200, response: {} };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD",
    "access-control-allow-headers": "content-type, authorization, x-api-key, x-request-id",
    ...extraHeaders,
  };
  if (statusCode === 204 || payload === undefined) {
    res.writeHead(statusCode, headers);
    res.end();
    return;
  }
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, { ...headers, "content-length": Buffer.byteLength(body) });
  res.end(body);
}

/**
 * Create a deterministic OpenAPI Mock Server.
 */
export function createMockServer(spec, options = {}) {
  const seed = Number(options.seed ?? 42);
  const routes = buildRoutes(spec);
  const stats = { requests: 0, validRequests: 0, rejectedRequests: 0 };

  const server = http.createServer(async (req, res) => {
    stats.requests++;

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD",
        "access-control-allow-headers": "content-type, authorization, x-api-key, x-request-id",
      });
      res.end();
      return;
    }

    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname;
    const method = (req.method || "GET").toUpperCase();

    let matchedRoute = null;
    let pathParams = {};

    for (const route of routes) {
      const m = pathname.match(route.regex);
      if (m) {
        matchedRoute = route;
        route.paramNames.forEach((name, idx) => {
          pathParams[name] = decodeURIComponent(m[idx + 1]);
        });
        break;
      }
    }

    if (!matchedRoute) {
      stats.rejectedRequests++;
      sendJson(res, 404, { error: "Not Found", message: `No OpenAPI route matches '${pathname}'` });
      return;
    }

    const entry = matchedRoute.methods[method];
    if (!entry) {
      stats.rejectedRequests++;
      const allow = Object.keys(matchedRoute.methods).join(", ");
      sendJson(res, 405, { error: "Method Not Allowed", allowed: Object.keys(matchedRoute.methods) }, { allow });
      return;
    }

    const { operation, parameters } = entry;
    const validationErrors = [];

    // 1. Validate path, query, and header parameters
    for (const param of parameters) {
      let rawVal;
      if (param.in === "path") rawVal = pathParams[param.name];
      else if (param.in === "query") rawVal = url.searchParams.get(param.name) ?? undefined;
      else if (param.in === "header") rawVal = req.headers[param.name.toLowerCase()];

      if (rawVal === undefined) {
        if (param.required || param.in === "path") {
          validationErrors.push({
            path: `${param.in}.${param.name}`,
            keyword: "required",
            message: `Missing required ${param.in} parameter '${param.name}'`,
          });
        }
        continue;
      }

      if (param.schema) {
        const coerced = coerceParameterValue(rawVal, param.schema);
        const check = validateSchema(coerced, param.schema, {
          path: `${param.in}.${param.name}`,
          direction: "request",
        });
        if (!check.valid) validationErrors.push(...check.errors);
      }
    }

    // 2. Validate requestBody if present or required
    let parsedBody;
    const rawBody = await readBody(req);
    const reqBodySpec = operation.requestBody;
    const jsonSchema = reqBodySpec?.content?.["application/json"]?.schema;

    if (rawBody.trim().length > 0) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch (err) {
        stats.rejectedRequests++;
        sendJson(res, 400, {
          error: "Malformed JSON",
          message: err.message,
        });
        return;
      }
      if (jsonSchema) {
        const check = validateSchema(parsedBody, jsonSchema, { path: "body", direction: "request" });
        if (!check.valid) validationErrors.push(...check.errors);
      }
    } else if (reqBodySpec?.required) {
      validationErrors.push({
        path: "body",
        keyword: "required",
        message: "Request body is required",
      });
    }

    if (validationErrors.length > 0) {
      stats.rejectedRequests++;
      sendJson(res, 400, {
        error: "Contract Validation Failed",
        endpoint: `${method} ${matchedRoute.pathTemplate}`,
        details: validationErrors,
      });
      return;
    }

    // 3. Build deterministic schema-conformant response
    stats.validRequests++;
    const { statusCode, response } = pickSuccessResponse(operation.responses);
    if (statusCode === 204) {
      sendJson(res, 204, undefined);
      return;
    }

    const resSchema = response?.content?.["application/json"]?.schema;
    if (!resSchema) {
      sendJson(res, statusCode, { ok: true });
      return;
    }

    const routeSeed = (seed ^ hashString(`${method}:${pathname}:${url.search}`)) >>> 0;
    const rng = createRng(routeSeed);
    const generated = generateValidValue(resSchema, rng, { direction: "response" });

    // Reflect path parameter IDs into top-level response object for realistic deterministic mocks
    if (generated && typeof generated === "object" && !Array.isArray(generated)) {
      for (const [pName, pVal] of Object.entries(pathParams)) {
        if (Object.prototype.hasOwnProperty.call(generated, pName)) {
          generated[pName] = coerceParameterValue(pVal, resSchema.properties?.[pName]);
        } else if (pName.toLowerCase().endsWith("id") && Object.prototype.hasOwnProperty.call(generated, "id")) {
          generated.id = coerceParameterValue(pVal, resSchema.properties?.id);
        }
      }
      // Also echo valid request body properties onto POST/PUT/PATCH responses when schema matches
      if (parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)) {
        for (const [k, v] of Object.entries(parsedBody)) {
          if (Object.prototype.hasOwnProperty.call(resSchema.properties || {}, k)) {
            generated[k] = v;
          }
        }
      }
    }

    sendJson(res, statusCode, generated);
  });

  let boundUrl = null;

  return {
    server,
    stats,
    get url() {
      return boundUrl;
    },
    start(port = 3898, host = "127.0.0.1") {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.removeListener("error", reject);
          const addr = server.address();
          boundUrl = `http://${host}:${addr.port}`;
          resolve({ url: boundUrl, port: addr.port, host });
        });
      });
    },
    stop() {
      return new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}
