// Recursive JSON Schema / OpenAPI 3.0 & 3.1 validator (zero dependencies).

const FORMAT_VALIDATORS = {
  uuid: (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v),
  email: (v) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v),
  "date-time": (v) =>
    /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(v) &&
    !Number.isNaN(Date.parse(v)),
  date: (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v + "T00:00:00Z")),
  uri: (v) => {
    try {
      const u = new URL(v);
      return Boolean(u.protocol && u.host);
    } catch {
      return false;
    }
  },
  url: (v) => FORMAT_VALIDATORS.uri(v),
  ipv4: (v) => /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(v),
  hostname: (v) => /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(v),
};

function getJsonType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  const t = typeof value;
  if (t === "number") return Number.isInteger(value) ? "integer" : "number";
  return t; // string, boolean, object, undefined
}

function matchesSingleType(value, expectedType) {
  if (expectedType === "null") return value === null;
  if (expectedType === "array") return Array.isArray(value);
  if (expectedType === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  if (expectedType === "integer") return typeof value === "number" && Number.isInteger(value);
  if (expectedType === "number") return typeof value === "number" && Number.isFinite(value);
  if (expectedType === "string") return typeof value === "string";
  if (expectedType === "boolean") return typeof value === "boolean";
  return true;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (a == null || b == null || typeof a !== typeof b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object") {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

/**
 * Validate a JS value against a resolved OpenAPI 3.0/3.1 JSON Schema.
 * @param {any} value
 * @param {object} schema
 * @param {{ path?: string, direction?: 'request'|'response'|'any', maxDepth?: number }} [options]
 * @returns {{ valid: boolean, errors: Array<{ path: string, keyword: string, message: string, expected?: any, actual?: any }> }}
 */
export function validateSchema(value, schema, options = {}) {
  const errors = [];
  const direction = options.direction ?? "any";
  const maxDepth = options.maxDepth ?? 40;

  function validate(val, sch, path, depth) {
    if (!sch || typeof sch !== "object") return;
    if (sch.$circularRef || depth > maxDepth) return;

    // Handle null / nullable (OpenAPI 3.0 nullable: true & 3.1 type: ["...", "null"])
    const allowedTypes = Array.isArray(sch.type) ? sch.type : sch.type ? [sch.type] : null;
    const isNullable = sch.nullable === true || (allowedTypes && allowedTypes.includes("null"));

    if (val === null) {
      if (isNullable) return;
      if (allowedTypes && !allowedTypes.includes("null")) {
        errors.push({
          path,
          keyword: "type",
          message: `Expected ${allowedTypes.join(" | ")} but got null`,
          expected: allowedTypes,
          actual: "null",
        });
        return;
      }
      if (sch.enum && !sch.enum.includes(null)) {
        errors.push({
          path,
          keyword: "enum",
          message: `Value null is not in allowed enum [${sch.enum.join(", ")}]`,
          expected: sch.enum,
          actual: null,
        });
      }
      return;
    }

    // Type check
    if (allowedTypes) {
      const ok = allowedTypes.some((t) => matchesSingleType(val, t));
      if (!ok) {
        errors.push({
          path,
          keyword: "type",
          message: `Expected ${allowedTypes.join(" | ")} but got ${getJsonType(val)}`,
          expected: allowedTypes,
          actual: getJsonType(val),
        });
        return; // Don't cascade type-specific errors when fundamental type is wrong
      }
    }

    // Const
    if (Object.prototype.hasOwnProperty.call(sch, "const") && !deepEqual(val, sch.const)) {
      errors.push({
        path,
        keyword: "const",
        message: `Value must equal constant ${JSON.stringify(sch.const)}`,
        expected: sch.const,
        actual: val,
      });
    }

    // Enum
    if (Array.isArray(sch.enum)) {
      const matched = sch.enum.some((e) => deepEqual(val, e));
      if (!matched) {
        errors.push({
          path,
          keyword: "enum",
          message: `Value ${JSON.stringify(val)} is not one of [${sch.enum.map((e) => JSON.stringify(e)).join(", ")}]`,
          expected: sch.enum,
          actual: val,
        });
      }
    }

    // Combinators: allOf, anyOf, oneOf, not
    if (Array.isArray(sch.allOf)) {
      for (const sub of sch.allOf) {
        validate(val, sub, path, depth + 1);
      }
    }

    if (Array.isArray(sch.anyOf) && sch.anyOf.length > 0) {
      const anyPassed = sch.anyOf.some((sub) => validateSchema(val, sub, { direction, maxDepth: maxDepth - depth }).valid);
      if (!anyPassed) {
        errors.push({
          path,
          keyword: "anyOf",
          message: `Value did not match any of the ${sch.anyOf.length} anyOf schemas`,
        });
      }
    }

    if (Array.isArray(sch.oneOf) && sch.oneOf.length > 0) {
      const matchCount = sch.oneOf.filter((sub) => validateSchema(val, sub, { direction, maxDepth: maxDepth - depth }).valid).length;
      if (matchCount !== 1) {
        errors.push({
          path,
          keyword: "oneOf",
          message: `Value must match exactly 1 oneOf schema, matched ${matchCount}`,
        });
      }
    }

    if (sch.not && typeof sch.not === "object") {
      if (validateSchema(val, sch.not, { direction, maxDepth: maxDepth - depth }).valid) {
        errors.push({
          path,
          keyword: "not",
          message: "Value must not match the 'not' schema",
        });
      }
    }

    // String constraints
    if (typeof val === "string") {
      if (typeof sch.minLength === "number" && val.length < sch.minLength) {
        errors.push({
          path,
          keyword: "minLength",
          message: `String length ${val.length} is less than minLength ${sch.minLength}`,
          expected: sch.minLength,
          actual: val.length,
        });
      }
      if (typeof sch.maxLength === "number" && val.length > sch.maxLength) {
        errors.push({
          path,
          keyword: "maxLength",
          message: `String length ${val.length} exceeds maxLength ${sch.maxLength}`,
          expected: sch.maxLength,
          actual: val.length,
        });
      }
      if (typeof sch.pattern === "string") {
        try {
          const re = new RegExp(sch.pattern);
          if (!re.test(val)) {
            errors.push({
              path,
              keyword: "pattern",
              message: `String '${val}' does not match pattern /${sch.pattern}/`,
              expected: sch.pattern,
              actual: val,
            });
          }
        } catch {
          // Invalid regex in spec; skip
        }
      }
      if (typeof sch.format === "string" && FORMAT_VALIDATORS[sch.format]) {
        if (!FORMAT_VALIDATORS[sch.format](val)) {
          errors.push({
            path,
            keyword: "format",
            message: `String '${val}' is not a valid '${sch.format}'`,
            expected: sch.format,
            actual: val,
          });
        }
      }
    }

    // Numeric constraints
    if (typeof val === "number") {
      if (typeof sch.minimum === "number") {
        if (sch.exclusiveMinimum === true ? val <= sch.minimum : val < sch.minimum) {
          errors.push({
            path,
            keyword: "minimum",
            message: `Number ${val} is less than ${sch.exclusiveMinimum === true ? "exclusive " : ""}minimum ${sch.minimum}`,
            expected: sch.minimum,
            actual: val,
          });
        }
      }
      if (typeof sch.exclusiveMinimum === "number" && val <= sch.exclusiveMinimum) {
        errors.push({
          path,
          keyword: "exclusiveMinimum",
          message: `Number ${val} must be > ${sch.exclusiveMinimum}`,
          expected: sch.exclusiveMinimum,
          actual: val,
        });
      }
      if (typeof sch.maximum === "number") {
        if (sch.exclusiveMaximum === true ? val >= sch.maximum : val > sch.maximum) {
          errors.push({
            path,
            keyword: "maximum",
            message: `Number ${val} exceeds ${sch.exclusiveMaximum === true ? "exclusive " : ""}maximum ${sch.maximum}`,
            expected: sch.maximum,
            actual: val,
          });
        }
      }
      if (typeof sch.exclusiveMaximum === "number" && val >= sch.exclusiveMaximum) {
        errors.push({
          path,
          keyword: "exclusiveMaximum",
          message: `Number ${val} must be < ${sch.exclusiveMaximum}`,
          expected: sch.exclusiveMaximum,
          actual: val,
        });
      }
      if (typeof sch.multipleOf === "number" && sch.multipleOf > 0) {
        const ratio = val / sch.multipleOf;
        if (Math.abs(ratio - Math.round(ratio)) > 1e-9) {
          errors.push({
            path,
            keyword: "multipleOf",
            message: `Number ${val} is not a multiple of ${sch.multipleOf}`,
            expected: sch.multipleOf,
            actual: val,
          });
        }
      }
    }

    // Array constraints
    if (Array.isArray(val)) {
      if (typeof sch.minItems === "number" && val.length < sch.minItems) {
        errors.push({
          path,
          keyword: "minItems",
          message: `Array length ${val.length} is less than minItems ${sch.minItems}`,
          expected: sch.minItems,
          actual: val.length,
        });
      }
      if (typeof sch.maxItems === "number" && val.length > sch.maxItems) {
        errors.push({
          path,
          keyword: "maxItems",
          message: `Array length ${val.length} exceeds maxItems ${sch.maxItems}`,
          expected: sch.maxItems,
          actual: val.length,
        });
      }
      if (sch.uniqueItems === true) {
        for (let i = 0; i < val.length; i++) {
          for (let j = i + 1; j < val.length; j++) {
            if (deepEqual(val[i], val[j])) {
              errors.push({
                path: `${path}[${j}]`,
                keyword: "uniqueItems",
                message: `Duplicate item at index ${j} (matches index ${i})`,
              });
              break;
            }
          }
        }
      }
      if (sch.items && typeof sch.items === "object") {
        for (let i = 0; i < val.length; i++) {
          validate(val[i], sch.items, `${path}[${i}]`, depth + 1);
        }
      }
    }

    // Object constraints
    if (val !== null && typeof val === "object" && !Array.isArray(val)) {
      const keys = Object.keys(val);
      if (typeof sch.minProperties === "number" && keys.length < sch.minProperties) {
        errors.push({
          path,
          keyword: "minProperties",
          message: `Object has ${keys.length} properties, fewer than minProperties ${sch.minProperties}`,
        });
      }
      if (typeof sch.maxProperties === "number" && keys.length > sch.maxProperties) {
        errors.push({
          path,
          keyword: "maxProperties",
          message: `Object has ${keys.length} properties, more than maxProperties ${sch.maxProperties}`,
        });
      }

      if (Array.isArray(sch.required)) {
        for (const reqKey of sch.required) {
          const propSchema = sch.properties?.[reqKey];
          if (direction === "request" && propSchema?.readOnly) continue;
          if (direction === "response" && propSchema?.writeOnly) continue;
          if (!Object.prototype.hasOwnProperty.call(val, reqKey) || val[reqKey] === undefined) {
            errors.push({
              path: path ? `${path}.${reqKey}` : reqKey,
              keyword: "required",
              message: `Missing required property '${reqKey}'`,
              expected: reqKey,
            });
          }
        }
      }

      const props = sch.properties || {};
      for (const [k, v] of Object.entries(val)) {
        const childPath = path ? `${path}.${k}` : k;
        if (Object.prototype.hasOwnProperty.call(props, k)) {
          validate(v, props[k], childPath, depth + 1);
        } else if (sch.additionalProperties === false) {
          errors.push({
            path: childPath,
            keyword: "additionalProperties",
            message: `Unexpected additional property '${k}'`,
            actual: k,
          });
        } else if (sch.additionalProperties && typeof sch.additionalProperties === "object") {
          validate(v, sch.additionalProperties, childPath, depth + 1);
        }
      }
    }
  }

  validate(value, schema, options.path ?? "$", 0);
  return { valid: errors.length === 0, errors };
}

/**
 * Coerce a string parameter (path/query/header) into its expected schema type before validation.
 */
export function coerceParameterValue(rawValue, schema) {
  if (rawValue === undefined || rawValue === null) return rawValue;
  if (!schema || typeof schema !== "object") return rawValue;
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];

  if (typeof rawValue === "string") {
    if (types.includes("integer") && /^[+-]?\d+$/.test(rawValue)) {
      return Number.parseInt(rawValue, 10);
    }
    if (types.includes("number") && /^[+-]?(?:\d+\.\d+|\d+)$/.test(rawValue)) {
      return Number.parseFloat(rawValue);
    }
    if (types.includes("boolean")) {
      if (rawValue === "true") return true;
      if (rawValue === "false") return false;
    }
    if (types.includes("array")) {
      return rawValue.split(",").map((item) => coerceParameterValue(item.trim(), schema.items));
    }
  }
  return rawValue;
}
