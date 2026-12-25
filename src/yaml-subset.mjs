// Zero-dependency YAML subset parser, JSON loader, $ref resolver, and OpenAPI 3.x validator.
import { readFileSync } from "node:fs";

/**
 * Strip unquoted YAML comments starting with # (preceded by start-of-line or whitespace).
 */
function stripComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\" && inDouble) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && line[i + 1] === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble) {
      if (i === 0 || line[i - 1] === " " || line[i - 1] === "\t") {
        return line.slice(0, i).trimEnd();
      }
    }
  }
  return line.trimEnd();
}

/**
 * Split a flow-style list or mapping by top-level delimiter (','), respecting quotes & brackets.
 */
function splitFlowItems(str) {
  const items = [];
  let cur = "";
  let depth = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "\\" && inDouble) {
      cur += ch + (str[i + 1] ?? "");
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && str[i + 1] === "'") {
        cur += "''";
        i++;
        continue;
      }
      inSingle = !inSingle;
      cur += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      cur += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "[" || ch === "{") depth++;
      else if (ch === "]" || ch === "}") depth--;
      else if (ch === "," && depth === 0) {
        if (cur.trim().length > 0) items.push(cur.trim());
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim().length > 0) items.push(cur.trim());
  return items;
}

/**
 * Find the first unquoted colon separator in a YAML mapping line.
 * Returns index of ':' or -1.
 */
function findMappingColon(str) {
  let inSingle = false;
  let inDouble = false;
  let depth = 0;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "\\" && inDouble) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && str[i + 1] === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "[" || ch === "{") depth++;
      else if (ch === "]" || ch === "}") depth--;
      else if (ch === ":" && depth === 0) {
        const next = str[i + 1];
        if (next === undefined || next === " " || next === "\t") {
          return i;
        }
      }
    }
  }
  return -1;
}

/**
 * Parse a YAML scalar or inline flow collection.
 */
function parseScalar(raw) {
  const s = raw.trim();
  if (s === "" || s === "null" || s === "~" || s === "Null" || s === "NULL") return null;
  if (s === "true" || s === "True" || s === "TRUE") return true;
  if (s === "false" || s === "False" || s === "FALSE") return false;

  // Double-quoted string
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1).replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
  }

  // Single-quoted string
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }

  // Flow sequence [...]
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitFlowItems(inner).map((item) => parseScalar(item));
  }

  // Flow mapping {...}
  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return {};
    const obj = {};
    for (const pair of splitFlowItems(inner)) {
      const idx = findMappingColon(pair);
      if (idx === -1) {
        const colonIdx = pair.indexOf(":");
        if (colonIdx !== -1) {
          const k = String(parseKey(pair.slice(0, colonIdx)));
          obj[k] = parseScalar(pair.slice(colonIdx + 1));
        }
      } else {
        const k = String(parseKey(pair.slice(0, idx)));
        obj[k] = parseScalar(pair.slice(idx + 1));
      }
    }
    return obj;
  }

  // Integer (decimal or hex)
  if (/^[+-]?(?:0|[1-9]\d*)$/.test(s)) {
    const n = Number(s);
    if (Number.isSafeInteger(n)) return n;
  }
  if (/^0x[0-9a-fA-F]+$/.test(s)) {
    return Number.parseInt(s, 16);
  }

  // Float
  if (/^[+-]?(?:\d+\.\d+|\.\d+|\d+(?:\.\d+)?[eE][+-]?\d+)$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n;
  }

  return s;
}

function parseKey(raw) {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return String(parseScalar(s));
  }
  return s;
}

/**
 * Parse a YAML string into a JS value (object, array, or scalar).
 */
export function parseYaml(text) {
  const rawLines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const lines = [];

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    const trimmed = raw.trim();
    if (trimmed === "---" || trimmed === "...") continue;
    if (trimmed === "" || trimmed.startsWith("#")) {
      lines.push({ indent: -1, text: "", raw, lineNo: i + 1, blank: true });
      continue;
    }
    let indent = 0;
    while (indent < raw.length && raw[indent] === " ") indent++;
    if (raw[indent] === "\t") {
      throw new SyntaxError(`YAML tabs are not allowed for indentation at line ${i + 1}`);
    }
    const content = stripComment(raw.slice(indent));
    if (content.trim() === "") {
      lines.push({ indent: -1, text: "", raw, lineNo: i + 1, blank: true });
      continue;
    }
    lines.push({ indent, text: content, raw, lineNo: i + 1, blank: false });
  }

  let pos = 0;

  function skipBlanks() {
    while (pos < lines.length && lines[pos].blank) pos++;
  }

  function parseBlockScalar(header, parentIndent) {
    const folded = header.startsWith(">");
    const chomp = header.includes("-") ? "strip" : header.includes("+") ? "keep" : "clip";
    const blockLines = [];
    let blockIndent = null;

    while (pos < lines.length) {
      const line = lines[pos];
      if (line.blank) {
        blockLines.push("");
        pos++;
        continue;
      }
      if (line.indent <= parentIndent) break;
      if (blockIndent === null) blockIndent = line.indent;
      const sliced = line.raw.length >= blockIndent ? line.raw.slice(blockIndent) : line.raw.trimStart();
      blockLines.push(sliced);
      pos++;
    }

    // Trim trailing blank lines according to chomp mode
    let trailingNewlines = 0;
    while (blockLines.length > 0 && blockLines[blockLines.length - 1] === "") {
      blockLines.pop();
      trailingNewlines++;
    }

    let result;
    if (!folded) {
      result = blockLines.join("\n");
    } else {
      const parts = [];
      for (let i = 0; i < blockLines.length; i++) {
        const cur = blockLines[i];
        const prev = i > 0 ? blockLines[i - 1] : null;
        if (cur === "") {
          parts.push("\n");
        } else if (prev === null || prev === "") {
          parts.push(cur);
        } else {
          parts.push(" " + cur);
        }
      }
      result = parts.join("");
    }

    if (chomp === "strip") return result;
    if (chomp === "keep") return result + "\n".repeat(trailingNewlines + 1);
    return blockLines.length > 0 ? result + "\n" : "";
  }

  function parseNode(minIndent) {
    skipBlanks();
    if (pos >= lines.length) return null;
    const first = lines[pos];
    if (first.indent < minIndent) return null;

    if (first.text === "-" || first.text.startsWith("- ")) {
      return parseSequence(first.indent);
    }
    const colonIdx = findMappingColon(first.text);
    if (colonIdx !== -1) {
      return parseMapping(first.indent);
    }

    pos++;
    return parseScalar(first.text);
  }

  function parseSequence(seqIndent) {
    const arr = [];
    while (pos < lines.length) {
      skipBlanks();
      if (pos >= lines.length) break;
      const line = lines[pos];
      if (line.indent < seqIndent) break;
      if (line.indent > seqIndent) break;
      if (!(line.text === "-" || line.text.startsWith("- "))) break;

      const rest = line.text === "-" ? "" : line.text.slice(2).trim();
      pos++;

      if (rest === "") {
        skipBlanks();
        if (pos < lines.length && lines[pos].indent > seqIndent) {
          arr.push(parseNode(lines[pos].indent));
        } else {
          arr.push(null);
        }
        continue;
      }

      if (/^[|>][+-]?$/.test(rest)) {
        arr.push(parseBlockScalar(rest, seqIndent));
        continue;
      }

      // Check for inline mapping inside sequence item: "- key: val"
      const colonIdx = findMappingColon(rest);
      if (colonIdx !== -1 && !rest.startsWith("{") && !rest.startsWith("[")) {
        const itemIndent = seqIndent + 2;
        const obj = {};
        const key = parseKey(rest.slice(0, colonIdx));
        const valRaw = rest.slice(colonIdx + 1).trim();

        if (valRaw === "") {
          skipBlanks();
          if (pos < lines.length && lines[pos].indent > itemIndent) {
            obj[key] = parseNode(lines[pos].indent);
          } else if (pos < lines.length && lines[pos].indent === itemIndent && (lines[pos].text === "-" || lines[pos].text.startsWith("- "))) {
            obj[key] = parseSequence(itemIndent);
          } else {
            obj[key] = null;
          }
        } else if (/^[|>][+-]?$/.test(valRaw)) {
          obj[key] = parseBlockScalar(valRaw, itemIndent);
        } else {
          obj[key] = parseScalar(valRaw);
        }

        // Continue reading sibling mapping keys at itemIndent
        while (pos < lines.length) {
          skipBlanks();
          if (pos >= lines.length) break;
          const next = lines[pos];
          if (next.indent < itemIndent) break;
          if (next.indent > itemIndent) break;
          if (next.text === "-" || next.text.startsWith("- ")) break;
          const nextColon = findMappingColon(next.text);
          if (nextColon === -1) break;
          const k2 = parseKey(next.text.slice(0, nextColon));
          const v2Raw = next.text.slice(nextColon + 1).trim();
          pos++;
          if (v2Raw === "") {
            skipBlanks();
            if (pos < lines.length && lines[pos].indent > itemIndent) {
              obj[k2] = parseNode(lines[pos].indent);
            } else if (pos < lines.length && lines[pos].indent === itemIndent && (lines[pos].text === "-" || lines[pos].text.startsWith("- "))) {
              obj[k2] = parseSequence(itemIndent);
            } else {
              obj[k2] = null;
            }
          } else if (/^[|>][+-]?$/.test(v2Raw)) {
            obj[k2] = parseBlockScalar(v2Raw, itemIndent);
          } else {
            obj[k2] = parseScalar(v2Raw);
          }
        }
        arr.push(obj);
        continue;
      }

      arr.push(parseScalar(rest));
    }
    return arr;
  }

  function parseMapping(mapIndent) {
    const obj = {};
    while (pos < lines.length) {
      skipBlanks();
      if (pos >= lines.length) break;
      const line = lines[pos];
      if (line.indent < mapIndent) break;
      if (line.indent > mapIndent) {
        throw new SyntaxError(`Unexpected indentation at line ${line.lineNo}`);
      }
      if (line.text === "-" || line.text.startsWith("- ")) break;

      const colonIdx = findMappingColon(line.text);
      if (colonIdx === -1) {
        throw new SyntaxError(`Expected key: value mapping at line ${line.lineNo}: ${line.text}`);
      }

      const key = parseKey(line.text.slice(0, colonIdx));
      const valRaw = line.text.slice(colonIdx + 1).trim();
      pos++;

      if (valRaw === "") {
        skipBlanks();
        if (pos < lines.length && lines[pos].indent > mapIndent) {
          obj[key] = parseNode(lines[pos].indent);
        } else if (pos < lines.length && lines[pos].indent === mapIndent && (lines[pos].text === "-" || lines[pos].text.startsWith("- "))) {
          // Sequence at same indent as mapping key (valid YAML!)
          obj[key] = parseSequence(mapIndent);
        } else {
          obj[key] = null;
        }
      } else if (/^[|>][+-]?$/.test(valRaw)) {
        obj[key] = parseBlockScalar(valRaw, mapIndent);
      } else {
        obj[key] = parseScalar(valRaw);
      }
    }
    return obj;
  }

  return parseNode(0);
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
 */
export function resolveRefs(rootDoc, { maxDepth = 64 } = {}) {
  const unresolvedRefs = [];
  const circularRefs = [];

  function walk(node, visiting, depth) {
    if (node == null || typeof node !== "object") return node;
    if (depth > maxDepth) {
      return { $circularRef: "#max-depth-exceeded" };
    }

    if (Array.isArray(node)) {
      return node.map((item) => walk(item, visiting, depth + 1));
    }

    if (typeof node.$ref === "string") {
      const ref = node.$ref;
      if (visiting.has(ref)) {
        circularRefs.push(ref);
        const sibling = {};
        for (const [k, v] of Object.entries(node)) {
          if (k !== "$ref") sibling[k] = walk(v, visiting, depth + 1);
        }
        return { ...sibling, $circularRef: ref };
      }

      let target;
      try {
        target = resolveJsonPointer(rootDoc, ref);
      } catch (err) {
        unresolvedRefs.push({ ref, message: err.message });
        return { ...node, $unresolvedRef: ref };
      }

      const nextVisiting = new Set(visiting);
      nextVisiting.add(ref);
      const resolvedTarget = walk(target, nextVisiting, depth + 1);

      // Preserve OpenAPI 3.1 sibling keywords (e.g., description, summary, nullable)
      const siblings = {};
      let hasSiblings = false;
      for (const [k, v] of Object.entries(node)) {
        if (k !== "$ref") {
          siblings[k] = walk(v, visiting, depth + 1);
          hasSiblings = true;
        }
      }
      if (hasSiblings && resolvedTarget && typeof resolvedTarget === "object" && !Array.isArray(resolvedTarget)) {
        return { ...resolvedTarget, ...siblings };
      }
      return resolvedTarget;
    }

    const out = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = walk(v, visiting, depth + 1);
    }
    return out;
  }

  const resolved = walk(rootDoc, new Set(), 0);
  return { resolved, unresolvedRefs, circularRefs: [...new Set(circularRefs)] };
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
