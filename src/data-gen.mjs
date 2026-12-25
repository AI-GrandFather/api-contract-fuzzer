// Seeded deterministic valid-data and adversarial-payload generator for OpenAPI 3.0/3.1 schemas.

/**
 * Deterministic Mulberry32 PRNG.
 */
export function createRng(seed = 42) {
  let state = (Number(seed) >>> 0) || 1;
  function next() {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  return {
    next,
    int(min, max) {
      const lo = Math.ceil(min);
      const hi = Math.floor(max);
      if (hi <= lo) return lo;
      return lo + Math.floor(next() * (hi - lo + 1));
    },
    pick(arr) {
      return arr[Math.floor(next() * arr.length)];
    },
    bool() {
      return next() < 0.5;
    },
    hex(len) {
      const chars = "0123456789abcdef";
      let out = "";
      for (let i = 0; i < len; i++) out += chars[Math.floor(next() * 16)];
      return out;
    },
  };
}

export function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const SAMPLE_WORDS = [
  "alpha", "bravo", "cobalt", "delta", "ember", "falcon",
  "granite", "harbor", "ivory", "jasper", "kestrel", "lumen",
  "maple", "nimbus", "onyx", "pixel", "quartz", "raven",
];

function generateUuid(rng) {
  return `${rng.hex(8)}-${rng.hex(4)}-4${rng.hex(3)}-${rng.pick(["8", "9", "a", "b"])}${rng.hex(3)}-${rng.hex(12)}`;
}

function generateString(schema, rng, fieldName = "") {
  if (schema.format === "uuid") return generateUuid(rng);
  if (schema.format === "email") {
    return `${rng.pick(SAMPLE_WORDS)}.${rng.int(10, 999)}@example.com`;
  }
  if (schema.format === "date-time") {
    const day = String(rng.int(1, 28)).padStart(2, "0");
    const hour = String(rng.int(0, 23)).padStart(2, "0");
    const min = String(rng.int(0, 59)).padStart(2, "0");
    return `2026-06-${day}T${hour}:${min}:00Z`;
  }
  if (schema.format === "date") {
    const month = String(rng.int(1, 12)).padStart(2, "0");
    const day = String(rng.int(1, 28)).padStart(2, "0");
    return `2026-${month}-${day}`;
  }
  if (schema.format === "uri" || schema.format === "url") {
    return `https://api.example.com/${rng.pick(SAMPLE_WORDS)}/${rng.int(1, 999)}`;
  }
  if (schema.format === "ipv4") {
    return `10.${rng.int(0, 255)}.${rng.int(0, 255)}.${rng.int(1, 254)}`;
  }
  if (schema.format === "hostname") {
    return `${rng.pick(SAMPLE_WORDS)}.example.com`;
  }

  // Handle common simple patterns
  if (typeof schema.pattern === "string") {
    if (schema.pattern === "^[A-Z]{2,4}$") return "USD";
    if (/^\^\[A-Z\]\{\d+\}\$$/.test(schema.pattern)) {
      const n = Number(schema.pattern.match(/\{(\d+)\}/)[1]);
      return "A".repeat(n);
    }
    if (/^\^\[a-z0-9-_\]\+\$$/i.test(schema.pattern)) {
      return `${rng.pick(SAMPLE_WORDS)}-${rng.int(1, 99)}`;
    }
  }

  const minLen = typeof schema.minLength === "number" ? schema.minLength : 1;
  const maxLen = typeof schema.maxLength === "number" ? schema.maxLength : Math.max(minLen + 12, 24);
  const targetLen = Math.min(maxLen, Math.max(minLen, 8));

  let base = fieldName ? `${fieldName}-${rng.pick(SAMPLE_WORDS)}` : `${rng.pick(SAMPLE_WORDS)}-${rng.int(10, 99)}`;
  while (base.length < minLen) base += "-" + rng.pick(SAMPLE_WORDS);
  if (base.length > targetLen && base.length > maxLen) {
    base = base.slice(0, maxLen);
  }
  if (base.length < minLen) {
    base = base.padEnd(minLen, "a");
  }
  return base;
}

function generateNumber(schema, rng, isInteger) {
  let min = typeof schema.minimum === "number" ? schema.minimum : 1;
  if (schema.exclusiveMinimum === true) min += isInteger ? 1 : 0.01;
  if (typeof schema.exclusiveMinimum === "number") min = schema.exclusiveMinimum + (isInteger ? 1 : 0.01);

  let max = typeof schema.maximum === "number" ? schema.maximum : Math.max(min + 100, 100);
  if (schema.exclusiveMaximum === true) max -= isInteger ? 1 : 0.01;
  if (typeof schema.exclusiveMaximum === "number") max = schema.exclusiveMaximum - (isInteger ? 1 : 0.01);

  if (max < min) max = min;

  let val;
  if (isInteger) {
    val = rng.int(Math.ceil(min), Math.floor(max));
  } else {
    val = Math.round((min + rng.next() * (max - min)) * 100) / 100;
  }

  if (typeof schema.multipleOf === "number" && schema.multipleOf > 0) {
    const step = schema.multipleOf;
    val = Math.ceil(min / step) * step;
    if (val > max) val = Math.floor(max / step) * step;
  }
  return val;
}

function resolveEffectiveType(schema) {
  if (!schema || typeof schema !== "object") return "string";
  if (Array.isArray(schema.type)) {
    const nonNull = schema.type.find((t) => t !== "null");
    return nonNull ?? "null";
  }
  if (typeof schema.type === "string") return schema.type;
  if (schema.properties || schema.additionalProperties) return "object";
  if (schema.items) return "array";
  return "string";
}

/**
 * Generate a deterministic schema-conformant value.
 */
export function generateValidValue(schema, rng = createRng(42), options = {}) {
  const depth = options.depth ?? 0;
  const maxDepth = options.maxDepth ?? 6;
  const direction = options.direction ?? "any";
  const fieldName = options.fieldName ?? "";
  const useExamples = options.useExamples ?? false;

  if (!schema || typeof schema !== "object" || schema.$circularRef || depth > maxDepth) {
    return undefined;
  }

  if (Object.prototype.hasOwnProperty.call(schema, "const")) {
    return structuredClone(schema.const);
  }

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return structuredClone(rng.pick(schema.enum));
  }

  if (useExamples && schema.example !== undefined) {
    return structuredClone(schema.example);
  }

  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const merged = {};
    for (const sub of schema.allOf) {
      const part = generateValidValue(sub, rng, { ...options, depth: depth + 1 });
      if (part && typeof part === "object" && !Array.isArray(part)) {
        Object.assign(merged, part);
      } else if (part !== undefined) {
        return part;
      }
    }
    return merged;
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    return generateValidValue(schema.oneOf[0], rng, { ...options, depth: depth + 1 });
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    return generateValidValue(schema.anyOf[0], rng, { ...options, depth: depth + 1 });
  }

  const type = resolveEffectiveType(schema);

  if (type === "null") return null;
  if (type === "boolean") return rng.bool();
  if (type === "integer") return generateNumber(schema, rng, true);
  if (type === "number") return generateNumber(schema, rng, false);
  if (type === "string") return generateString(schema, rng, fieldName);

  if (type === "array") {
    const minItems = typeof schema.minItems === "number" ? schema.minItems : 1;
    const maxItems = typeof schema.maxItems === "number" ? Math.min(schema.maxItems, 5) : Math.max(minItems, 2);
    const count = Math.min(maxItems, Math.max(minItems, 1));
    const arr = [];
    for (let i = 0; i < count; i++) {
      const item = generateValidValue(schema.items || { type: "string" }, rng, {
        ...options,
        depth: depth + 1,
        fieldName: `${fieldName}_item`,
      });
      if (item !== undefined) arr.push(item);
    }
    return arr;
  }

  if (type === "object") {
    const obj = {};
    const props = schema.properties || {};
    const reqSet = new Set(Array.isArray(schema.required) ? schema.required : []);

    for (const [key, propSchema] of Object.entries(props)) {
      if (direction === "request" && propSchema?.readOnly) continue;
      if (direction === "response" && propSchema?.writeOnly) continue;
      if (propSchema?.$circularRef && !reqSet.has(key)) continue;

      const val = generateValidValue(propSchema, rng, {
        ...options,
        depth: depth + 1,
        fieldName: key,
      });
      if (val !== undefined) {
        obj[key] = val;
      }
    }
    return obj;
  }

  return null;
}

/**
 * Generate a targeted list of adversarial fuzz payloads from an OpenAPI request schema.
 * Each entry has: { name, category, body?, rawBody?, expectRejection: boolean, description }
 */
export function generateAdversarialPayloads(schema, rng = createRng(42)) {
  const cases = [];
  if (!schema || typeof schema !== "object") return cases;

  const base = generateValidValue(schema, rng, { direction: "request" });
  const type = resolveEffectiveType(schema);

  // 1. Always include a malformed JSON raw body test
  cases.push({
    name: "malformed-json",
    category: "malformed-json",
    rawBody: '{"broken": [1, 2,',
    expectRejection: true,
    description: "Truncated malformed JSON payload",
  });

  if (type !== "object" || !base || typeof base !== "object" || Array.isArray(base)) {
    cases.push({
      name: "type-confusion-root",
      category: "type-confusion",
      body: type === "array" ? { unexpected: true } : ["wrong", "root", "type"],
      expectRejection: true,
      description: "Root payload type confusion",
    });
    return cases;
  }

  const props = schema.properties || {};
  const required = Array.isArray(schema.required) ? schema.required : [];

  // 2. Missing required fields (up to 3)
  for (const reqKey of required.slice(0, 3)) {
    if (props[reqKey]?.readOnly) continue;
    const mutated = structuredClone(base);
    delete mutated[reqKey];
    cases.push({
      name: `missing-required:${reqKey}`,
      category: "missing-required",
      body: mutated,
      expectRejection: true,
      description: `Omitted required property '${reqKey}'`,
    });
  }

  // 3. Per-property adversarial mutations
  let addedTypeConfusion = 0;
  let addedNullInjection = 0;
  let addedBoundary = 0;
  let addedEnum = 0;
  let addedFormat = 0;

  for (const [key, propSchema] of Object.entries(props)) {
    if (!propSchema || propSchema.readOnly) continue;
    const pType = resolveEffectiveType(propSchema);
    const isNullable = propSchema.nullable === true || (Array.isArray(propSchema.type) && propSchema.type.includes("null"));

    // Type confusion
    if (addedTypeConfusion < 2) {
      const mutated = structuredClone(base);
      if (pType === "string") mutated[key] = 987654321;
      else if (pType === "integer" || pType === "number") mutated[key] = "not-a-number";
      else if (pType === "boolean") mutated[key] = "definitely-not-bool";
      else if (pType === "array") mutated[key] = { notAnArray: true };
      else if (pType === "object") mutated[key] = "not-an-object";
      cases.push({
        name: `type-confusion:${key}`,
        category: "type-confusion",
        body: mutated,
        expectRejection: true,
        description: `Wrong JSON type injected into '${key}' (expected ${pType})`,
      });
      addedTypeConfusion++;
    }

    // Null injection on non-nullable required property
    if (!isNullable && required.includes(key) && addedNullInjection < 2) {
      const mutated = structuredClone(base);
      mutated[key] = null;
      cases.push({
        name: `null-injection:${key}`,
        category: "null-injection",
        body: mutated,
        expectRejection: true,
        description: `Injected null into non-nullable required field '${key}'`,
      });
      addedNullInjection++;
    }

    // Enum violation
    if (Array.isArray(propSchema.enum) && addedEnum < 2) {
      const mutated = structuredClone(base);
      mutated[key] = "__FUZZ_INVALID_ENUM__";
      cases.push({
        name: `invalid-enum:${key}`,
        category: "invalid-enum",
        body: mutated,
        expectRejection: true,
        description: `Injected out-of-enum value into '${key}'`,
      });
      addedEnum++;
    }

    // Boundary numbers
    if ((pType === "integer" || pType === "number") && addedBoundary < 2) {
      const mutated = structuredClone(base);
      if (typeof propSchema.minimum === "number") {
        mutated[key] = propSchema.minimum - 1;
      } else if (typeof propSchema.maximum === "number") {
        mutated[key] = propSchema.maximum + 1;
      } else {
        mutated[key] = -2147483649;
      }
      cases.push({
        name: `boundary-number:${key}`,
        category: "boundary-number",
        body: mutated,
        expectRejection: typeof propSchema.minimum === "number" || typeof propSchema.maximum === "number",
        description: `Boundary/out-of-range numeric value (${mutated[key]}) for '${key}'`,
      });
      addedBoundary++;
    }

    // String boundaries & injection probes
    if (pType === "string" && !propSchema.enum && addedFormat < 2) {
      if (propSchema.format) {
        const mutated = structuredClone(base);
        mutated[key] = "not-a-valid-" + propSchema.format;
        cases.push({
          name: `invalid-format:${key}`,
          category: "invalid-format",
          body: mutated,
          expectRejection: true,
          description: `Invalid '${propSchema.format}' string for '${key}'`,
        });
        addedFormat++;
      } else if (typeof propSchema.maxLength === "number" || typeof propSchema.minLength === "number") {
        const mutated = structuredClone(base);
        mutated[key] = typeof propSchema.maxLength === "number" ? "A".repeat(propSchema.maxLength + 25) : "";
        cases.push({
          name: `string-boundary:${key}`,
          category: "string-boundary",
          body: mutated,
          expectRejection: true,
          description: `Out-of-bounds string length for '${key}'`,
        });
        addedFormat++;
      }
    }
  }

  // 4. Security probe payload (SQLi / traversal / XSS characters in first free-form string)
  const freeStringKey = Object.keys(props).find(
    (k) => resolveEffectiveType(props[k]) === "string" && !props[k].enum && !props[k].format && !props[k].readOnly
  );
  if (freeStringKey) {
    const mutated = structuredClone(base);
    mutated[freeStringKey] = "' OR 1=1 -- <script>alert(1)</script>";
    cases.push({
      name: `security-probe:${freeStringKey}`,
      category: "security-probe",
      body: mutated,
      expectRejection: false, // Server may accept or sanitize, but must NOT 500 or leak stack trace
      description: `Injection probe string in '${freeStringKey}'`,
    });
  }

  // 5. Unexpected extra property when additionalProperties: false
  if (schema.additionalProperties === false) {
    const mutated = structuredClone(base);
    mutated.__unexpected_fuzz_field = "injected";
    cases.push({
      name: "extra-properties",
      category: "extra-properties",
      body: mutated,
      expectRejection: true,
      description: "Injected undeclared property when additionalProperties is false",
    });
  }

  return cases;
}
