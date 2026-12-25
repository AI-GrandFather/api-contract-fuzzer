// YAML/JSON loader, $ref resolver, and OpenAPI 3.x validator.
import { readFileSync } from "node:fs";
import { parseDocument } from "yaml";

/** Parse a YAML 1.2 document into plain JavaScript values. */
export function parseYaml(text) {
  const doc = parseDocument(text, { prettyErrors: true });
  if (doc.errors.length > 0) throw new SyntaxError(doc.errors[0].message);
  // Large specs legitimately reuse anchors, so lift the default alias limit.
  return doc.toJS({ maxAliasCount: 10_000 });
}

/**
 * Resolve a JSON Pointer (e.g., "#/components/schemas/Pet") within rootDoc.
 */
export function resolveJsonPointer(rootDoc, pointer) {
  if (typeof pointer !== "string" || !pointer.startsWith("#")) {
    throw new Error(`Unsupported $ref (only local JSON Pointers '#/' are supported): ${pointer}`);
  }
  if (pointer === "#" || pointer === "#/") return rootDoc;
  const parts = pointer
    .slice(2)
    .split("/")
    .map((p) => decodeURIComponent(p.replace(/~1/g, "/").replace(/~0/g, "~")));

  let current = rootDoc;
  for (const part of parts) {
    if (current == null || typeof current !== "object" || !(part in current)) {
      throw new Error(`Unresolved $ref pointer: ${pointer} (missing segment '${part}')`);
    }
    current = current[part];
  }
  return current;
}

/**
 * Deeply resolve all local $ref pointers in an OpenAPI document with circular-ref protection.
 * Circular references are replaced with a safe sentinel { $circularRef: ref } so downstream
 * validators, diff engines, and generators never infinite-loop.
 *
 * Large real-world specs (Stripe, GitHub) reference the same schemas thousands of times, so
 * expanding every use separately grows exponentially. Two rules keep this bounded:
 *  1. A schema whose expansion never touched an enclosing ref is context-free: it is resolved
 *     once and the same object is shared by every use.
 *  2. After `maxNodes` visited nodes, context-dependent expansions are shared too. Those may
 *     cut a cycle one level earlier than a full expansion would.
 */
export function resolveRefs(rootDoc, { maxDepth = 64, maxNodes = 250_000 } = {}) {
  const unresolvedRefs = [];
  const seenUnresolved = new Set();
  const circularRefs = new Set();
  const cache = new Map();
  const stack = new Map(); // ref -> position among the refs currently being expanded
  let visited = 0;
  // Lowest enclosing-ref position the current expansion depended on (Infinity = none).
  let dependsOn = Infinity;

  function walk(node, depth) {
    if (node == null || typeof node !== "object") return node;
    visited++;
    if (depth > maxDepth) {
      dependsOn = -1;
      return { $circularRef: "#max-depth-exceeded" };
    }
    if (Array.isArray(node)) return node.map((item) => walk(item, depth + 1));
    if (typeof node.$ref === "string") return walkRef(node, depth);

    const out = {};
    for (const [k, v] of Object.entries(node)) out[k] = walk(v, depth + 1);
    return out;
  }

  function walkSiblings(node, depth) {
    const siblings = {};
    for (const [k, v] of Object.entries(node)) {
      if (k !== "$ref") siblings[k] = walk(v, depth + 1);
    }
    return siblings;
  }

  function walkRef(node, depth) {
    const ref = node.$ref;
    if (stack.has(ref)) {
      circularRefs.add(ref);
      dependsOn = Math.min(dependsOn, stack.get(ref));
      return { ...walkSiblings(node, depth), $circularRef: ref };
    }

    let resolvedTarget;
    if (cache.has(ref)) {
      resolvedTarget = cache.get(ref);
    } else {
      let target;
      try {
        target = resolveJsonPointer(rootDoc, ref);
      } catch (err) {
        if (!seenUnresolved.has(ref)) {
          seenUnresolved.add(ref);
          unresolvedRefs.push({ ref, message: err.message });
        }
        return { ...node, $unresolvedRef: ref };
      }

      const position = stack.size;
      const outerDependsOn = dependsOn;
      dependsOn = Infinity;
      stack.set(ref, position);
      resolvedTarget = walk(target, depth + 1);
      stack.delete(ref);

      const contextFree = dependsOn >= position;
      if (contextFree || visited > maxNodes) cache.set(ref, resolvedTarget);
      dependsOn = contextFree ? outerDependsOn : Math.min(outerDependsOn, dependsOn);
    }

    // Preserve OpenAPI 3.1 sibling keywords (e.g., description, summary, nullable)
    const siblings = walkSiblings(node, depth);
    if (
      Object.keys(siblings).length > 0 &&
      resolvedTarget && typeof resolvedTarget === "object" && !Array.isArray(resolvedTarget)
    ) {
      return { ...resolvedTarget, ...siblings };
    }
    return resolvedTarget;
  }

  const resolved = walk(rootDoc, 0);
  return { resolved, unresolvedRefs, circularRefs: [...circularRefs] };
}

/**
 * Parse an OpenAPI spec from a JSON or YAML string and resolve $refs.
 */
export function loadSpecFromString(content, { filename = "", resolve = true } = {}) {
  const trimmed = content.trim();
  let raw;
  const looksJson = filename.endsWith(".json") || trimmed.startsWith("{");
  if (looksJson) {
    try {
      raw = JSON.parse(trimmed);
    } catch {
      raw = parseYaml(content);
    }
  } else {
    raw = parseYaml(content);
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("OpenAPI specification root must be a JSON/YAML object");
  }

  if (!resolve) {
    return { raw, spec: raw, unresolvedRefs: [], circularRefs: [] };
  }

  const { resolved, unresolvedRefs, circularRefs } = resolveRefs(raw);
  return { raw, spec: resolved, unresolvedRefs, circularRefs };
}

/**
 * Load an OpenAPI spec from disk (YAML or JSON) and resolve $refs.
 */
export function loadSpecFile(filePath, options = {}) {
  const content = readFileSync(filePath, "utf8");
  return loadSpecFromString(content, { ...options, filename: filePath });
}

export const HTTP_METHODS = ["get", "post", "put", "patch", "delete", "head", "options", "trace"];

/**
 * Validate OpenAPI 3.0 / 3.1 structural integrity.
 */
export function validateOpenApiStructure(spec, { unresolvedRefs = [], circularRefs = [] } = {}) {
  const errors = [];
  const warnings = [];

  if (!spec || typeof spec !== "object") {
    return { valid: false, version: null, errors: ["Spec must be an object"], warnings: [], stats: {} };
  }

  const version = typeof spec.openapi === "string" ? spec.openapi : null;
  if (!version) {
    errors.push("Missing required top-level 'openapi' version field (expected 3.0.x or 3.1.x)");
  } else if (!/^3\.[01]\.\d+/.test(version)) {
    errors.push(`Unsupported OpenAPI version '${version}' (expected 3.0.x or 3.1.x)`);
  }

  if (!spec.info || typeof spec.info !== "object") {
    errors.push("Missing required top-level 'info' object");
  } else {
    if (!spec.info.title) errors.push("Missing required 'info.title'");
    if (!spec.info.version) errors.push("Missing required 'info.version'");
  }

  for (const u of unresolvedRefs) {
    errors.push(`Unresolved $ref '${u.ref}': ${u.message}`);
  }

  if (circularRefs.length > 0) {
    warnings.push(`Detected ${circularRefs.length} circular $ref(s): ${circularRefs.join(", ")} (guarded safely)`);
  }

  if (!spec.paths || typeof spec.paths !== "object") {
    errors.push("Missing required top-level 'paths' object");
  }

  let pathCount = 0;
  let operationCount = 0;
  const operationIds = new Set();

  if (spec.paths && typeof spec.paths === "object") {
    for (const [pathKey, pathItem] of Object.entries(spec.paths)) {
      if (!pathKey.startsWith("/")) {
        errors.push(`Path '${pathKey}' must start with '/'`);
      }
      if (!pathItem || typeof pathItem !== "object") {
        errors.push(`Path '${pathKey}' must be an object`);
        continue;
      }
      pathCount++;

      // Extract template parameters from path
      const templateParams = [...pathKey.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
      const pathLevelParams = Array.isArray(pathItem.parameters) ? pathItem.parameters : [];

      for (const method of HTTP_METHODS) {
        const op = pathItem[method];
        if (!op || typeof op !== "object") continue;
        operationCount++;

        if (op.operationId) {
          if (operationIds.has(op.operationId)) {
            errors.push(`Duplicate operationId '${op.operationId}' on ${method.toUpperCase()} ${pathKey}`);
          }
          operationIds.add(op.operationId);
        }

        if (!op.responses || typeof op.responses !== "object" || Object.keys(op.responses).length === 0) {
          errors.push(`${method.toUpperCase()} ${pathKey} is missing required 'responses'`);
        }

        const allParams = [...pathLevelParams, ...(Array.isArray(op.parameters) ? op.parameters : [])];
        const declaredPathParams = new Set(
          allParams.filter((p) => p && p.in === "path").map((p) => p.name)
        );
        for (const tp of templateParams) {
          if (!declaredPathParams.has(tp)) {
            warnings.push(`${method.toUpperCase()} ${pathKey} uses path template '{${tp}}' without declaring a path parameter named '${tp}'`);
          }
        }
        for (const p of allParams) {
          if (!p || !p.name || !p.in) {
            errors.push(`${method.toUpperCase()} ${pathKey} has a parameter missing 'name' or 'in'`);
          } else if (p.in === "path" && p.required !== true) {
            warnings.push(`${method.toUpperCase()} ${pathKey} path parameter '${p.name}' should have required: true`);
          }
        }
      }
    }
  }

  const schemaCount = spec.components?.schemas ? Object.keys(spec.components.schemas).length : 0;

  return {
    valid: errors.length === 0,
    version,
    errors,
    warnings,
    stats: {
      paths: pathCount,
      operations: operationCount,
      schemas: schemaCount,
      circularRefs: circularRefs.length,
    },
  };
}
