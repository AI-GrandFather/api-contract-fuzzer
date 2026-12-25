// OpenAPI 3.0/3.1 Breaking-Change Diff Engine.
import { HTTP_METHODS } from "./yaml-subset.mjs";

function normalizePath(p) {
  return p.replace(/\{[^}]+\}/g, "{*}");
}

function getTypes(schema) {
  if (!schema || typeof schema !== "object") return [];
  const types = Array.isArray(schema.type) ? [...schema.type] : schema.type ? [schema.type] : [];
  if (schema.nullable && !types.includes("null")) types.push("null");
  return [...new Set(types)].sort();
}

function getParamMap(pathItem, operation) {
  const map = new Map();
  const list = [
    ...(Array.isArray(pathItem?.parameters) ? pathItem.parameters : []),
    ...(Array.isArray(operation?.parameters) ? operation.parameters : []),
  ];
  for (const p of list) {
    if (!p || !p.name || !p.in) continue;
    map.set(`${p.in}:${p.name}`, p);
  }
  return map;
}

/**
 * Compare two JSON Schemas in either 'request' or 'response' direction.
 * Direction matters!
 *  - Request: tightening constraints / narrowing enum / adding required fields = BREAKING; loosening = NON-BREAKING.
 *  - Response: widening types / removing properties / making required optional / widening enum = BREAKING; adding properties = NON-BREAKING.
 */
function diffSchemas(oldSchema, newSchema, { direction, location, method, path, changes, depth = 0 }) {
  if (depth > 25) return;
  if (!oldSchema && !newSchema) return;
  if (oldSchema?.$circularRef || newSchema?.$circularRef) return;

  if (!oldSchema && newSchema) {
    changes.push({
      severity: direction === "request" ? "breaking" : "non-breaking",
      code: `${direction}-schema-added`,
      method,
      path,
      location,
      message: `Added ${direction} schema at ${location}`,
    });
    return;
  }
  if (oldSchema && !newSchema) {
    changes.push({
      severity: direction === "response" ? "breaking" : "non-breaking",
      code: `${direction}-schema-removed`,
      method,
      path,
      location,
      message: `Removed ${direction} schema at ${location}`,
    });
    return;
  }

  // 1. Type comparison
  const oldTypes = getTypes(oldSchema);
  const newTypes = getTypes(newSchema);
  const oldTypeKey = oldTypes.join("|");
  const newTypeKey = newTypes.join("|");

  if (oldTypeKey !== newTypeKey && (oldTypes.length > 0 || newTypes.length > 0)) {
    const removedTypes = oldTypes.filter((t) => !newTypes.includes(t));
    const addedTypes = newTypes.filter((t) => !oldTypes.includes(t));

    // Special case: integer -> number in request is widening (non-breaking), in response is widening (breaking)
    const intToNum = oldTypes.includes("integer") && !oldTypes.includes("number") && newTypes.includes("number");
    const numToInt = oldTypes.includes("number") && !oldTypes.includes("integer") && newTypes.includes("integer");

    let isBreaking;
    if (direction === "request") {
      // Removing an accepted request type is breaking unless integer->number
      isBreaking = removedTypes.some((t) => !(t === "integer" && intToNum));
    } else {
      // Adding a new possible response type (including null!) or changing type is breaking unless number->integer
      isBreaking = addedTypes.length > 0 || (removedTypes.length > 0 && !numToInt);
    }

    changes.push({
      severity: isBreaking ? "breaking" : "non-breaking",
      code: `${direction}-type-changed`,
      method,
      path,
      location,
      message: `${direction === "request" ? "Request" : "Response"} type changed at ${location}: ${oldTypeKey || "any"} -> ${newTypeKey || "any"}`,
    });
  }

  // 2. Format comparison
  if (oldSchema.format !== newSchema.format) {
    if (direction === "request" && newSchema.format && !oldSchema.format) {
      changes.push({
        severity: "breaking",
        code: "request-format-added",
        method,
        path,
        location,
        message: `Added format '${newSchema.format}' restriction on request at ${location}`,
      });
    } else if (oldSchema.format && newSchema.format) {
      changes.push({
        severity: "breaking",
        code: `${direction}-format-changed`,
        method,
        path,
        location,
        message: `Changed format at ${location}: '${oldSchema.format}' -> '${newSchema.format}'`,
      });
    }
  }

  // 3. Enum comparison
  if (Array.isArray(oldSchema.enum) || Array.isArray(newSchema.enum)) {
    const oldEnum = Array.isArray(oldSchema.enum) ? oldSchema.enum : null;
    const newEnum = Array.isArray(newSchema.enum) ? newSchema.enum : null;

    if (!oldEnum && newEnum) {
      changes.push({
        severity: direction === "request" ? "breaking" : "non-breaking",
        code: `${direction}-enum-added`,
        method,
        path,
        location,
        message: `Added enum constraint [${newEnum.join(", ")}] at ${location}`,
      });
    } else if (oldEnum && !newEnum) {
      changes.push({
        severity: direction === "response" ? "breaking" : "non-breaking",
        code: `${direction}-enum-removed`,
        method,
        path,
        location,
        message: `Removed enum constraint at ${location}`,
      });
    } else if (oldEnum && newEnum) {
      const removed = oldEnum.filter((v) => !newEnum.includes(v));
      const added = newEnum.filter((v) => !oldEnum.includes(v));
      if (removed.length > 0) {
        changes.push({
          severity: direction === "request" ? "breaking" : "non-breaking",
          code: `${direction}-enum-narrowed`,
          method,
          path,
          location,
          message: `Removed enum value(s) [${removed.join(", ")}] at ${location}`,
        });
      }
      if (added.length > 0) {
        changes.push({
          severity: direction === "response" ? "breaking" : "non-breaking",
          code: `${direction}-enum-widened`,
          method,
          path,
          location,
          message: `Added enum value(s) [${added.join(", ")}] at ${location}`,
        });
      }
    }
  }

  // 4. Constraint tightening / loosening (min/max, minLength/maxLength, minItems/maxItems, pattern)
  const lowerBounds = ["minimum", "minLength", "minItems"];
  for (const key of lowerBounds) {
    const o = oldSchema[key];
    const n = newSchema[key];
    if (o === n) continue;
    const tightened = (o === undefined && n !== undefined) || (o !== undefined && n !== undefined && n > o);
    const loosened = (o !== undefined && n === undefined) || (o !== undefined && n !== undefined && n < o);
    if (tightened) {
      changes.push({
        severity: direction === "request" ? "breaking" : "non-breaking",
        code: `${direction}-constraint-tightened`,
        method,
        path,
        location,
        message: `Tightened ${key} at ${location}: ${o ?? "none"} -> ${n}`,
      });
    } else if (loosened) {
      changes.push({
        severity: direction === "response" ? "breaking" : "non-breaking",
        code: `${direction}-constraint-loosened`,
        method,
        path,
        location,
        message: `Loosened ${key} at ${location}: ${o} -> ${n ?? "none"}`,
      });
    }
  }

  const upperBounds = ["maximum", "maxLength", "maxItems"];
  for (const key of upperBounds) {
    const o = oldSchema[key];
    const n = newSchema[key];
    if (o === n) continue;
    const tightened = (o === undefined && n !== undefined) || (o !== undefined && n !== undefined && n < o);
    const loosened = (o !== undefined && n === undefined) || (o !== undefined && n !== undefined && n > o);
    if (tightened) {
      changes.push({
        severity: direction === "request" ? "breaking" : "non-breaking",
        code: `${direction}-constraint-tightened`,
        method,
        path,
        location,
        message: `Tightened ${key} at ${location}: ${o ?? "none"} -> ${n}`,
      });
    } else if (loosened) {
      changes.push({
        severity: direction === "response" ? "breaking" : "non-breaking",
        code: `${direction}-constraint-loosened`,
        method,
        path,
        location,
        message: `Loosened ${key} at ${location}: ${o} -> ${n ?? "none"}`,
      });
    }
  }

  if (oldSchema.pattern !== newSchema.pattern) {
    if (newSchema.pattern && direction === "request") {
      changes.push({
        severity: "breaking",
        code: "request-pattern-changed",
        method,
        path,
        location,
        message: `Changed regex pattern at ${location}: ${oldSchema.pattern ?? "none"} -> ${newSchema.pattern}`,
      });
    }
  }

  // 5. Object properties & required fields
  const oldProps = oldSchema.properties || {};
  const newProps = newSchema.properties || {};
  const oldReq = new Set(Array.isArray(oldSchema.required) ? oldSchema.required : []);
  const newReq = new Set(Array.isArray(newSchema.required) ? newSchema.required : []);

  // additionalProperties narrowed to false on request
  if (direction === "request" && oldSchema.additionalProperties !== false && newSchema.additionalProperties === false) {
    changes.push({
      severity: "breaking",
      code: "request-additional-properties-disallowed",
      method,
      path,
      location,
      message: `Disallowed additionalProperties on request at ${location}`,
    });
  }

  const allPropNames = new Set([...Object.keys(oldProps), ...Object.keys(newProps)]);
  for (const prop of allPropNames) {
    const childLoc = `${location}.${prop}`;
    const inOld = Object.prototype.hasOwnProperty.call(oldProps, prop);
    const inNew = Object.prototype.hasOwnProperty.call(newProps, prop);
    const wasReq = oldReq.has(prop);
    const isReq = newReq.has(prop);

    if (inOld && !inNew) {
      changes.push({
        severity: direction === "response" ? "breaking" : (newSchema.additionalProperties === false ? "breaking" : "non-breaking"),
        code: `${direction}-property-removed`,
        method,
        path,
        location: childLoc,
        message: `Removed ${direction} property '${prop}' at ${location}`,
      });
      continue;
    }

    if (!inOld && inNew) {
      if (direction === "request") {
        changes.push({
          severity: isReq ? "breaking" : "non-breaking",
          code: isReq ? "request-property-required-added" : "request-property-optional-added",
          method,
          path,
          location: childLoc,
          message: `Added ${isReq ? "required" : "optional"} request property '${prop}' at ${location}`,
        });
      } else {
        changes.push({
          severity: "non-breaking",
          code: "response-property-added",
          method,
          path,
          location: childLoc,
          message: `Added response property '${prop}' at ${location}`,
        });
      }
      continue;
    }

    // Present in both: check requiredness change
    if (!wasReq && isReq) {
      changes.push({
        severity: direction === "request" ? "breaking" : "non-breaking",
        code: `${direction}-property-became-required`,
        method,
        path,
        location: childLoc,
        message: `Property '${prop}' became required in ${direction} at ${location}`,
      });
    } else if (wasReq && !isReq) {
      changes.push({
        severity: direction === "response" ? "breaking" : "non-breaking",
        code: `${direction}-property-became-optional`,
        method,
        path,
        location: childLoc,
        message: `Property '${prop}' became optional in ${direction} at ${location}`,
      });
    }

    diffSchemas(oldProps[prop], newProps[prop], {
      direction,
      location: childLoc,
      method,
      path,
      changes,
      depth: depth + 1,
    });
  }

  // 6. Array items
  if (oldSchema.items || newSchema.items) {
    diffSchemas(oldSchema.items, newSchema.items, {
      direction,
      location: `${location}[]`,
      method,
      path,
      changes,
      depth: depth + 1,
    });
  }
}

/**
 * Diff two resolved OpenAPI 3.0/3.1 specifications.
 */
export function diffSpecs(oldSpec, newSpec) {
  const changes = [];
  const oldPaths = oldSpec?.paths || {};
  const newPaths = newSpec?.paths || {};

  // Index new paths by normalized template so /pets/{id} matches /pets/{petId}
  const newByNorm = new Map();
  for (const [p, item] of Object.entries(newPaths)) {
    newByNorm.set(normalizePath(p), { path: p, item });
  }
  const matchedNewNorms = new Set();

  for (const [oldPath, oldPathItem] of Object.entries(oldPaths)) {
    const norm = normalizePath(oldPath);
    const match = newByNorm.get(norm);

    if (!match) {
      for (const method of HTTP_METHODS) {
        if (oldPathItem?.[method]) {
          changes.push({
            severity: "breaking",
            code: "endpoint-removed",
            method: method.toUpperCase(),
            path: oldPath,
            location: `${method.toUpperCase()} ${oldPath}`,
            message: `Removed endpoint ${method.toUpperCase()} ${oldPath}`,
          });
        }
      }
      continue;
    }

    matchedNewNorms.add(norm);
    const newPathItem = match.item;

    for (const method of HTTP_METHODS) {
      const oldOp = oldPathItem?.[method];
      const newOp = newPathItem?.[method];
      const M = method.toUpperCase();

      if (oldOp && !newOp) {
        changes.push({
          severity: "breaking",
          code: "endpoint-removed",
          method: M,
          path: oldPath,
          location: `${M} ${oldPath}`,
          message: `Removed method ${M} on ${oldPath}`,
        });
        continue;
      }

      if (!oldOp && newOp) {
        changes.push({
          severity: "non-breaking",
          code: "endpoint-added",
          method: M,
          path: match.path,
          location: `${M} ${match.path}`,
          message: `Added new endpoint ${M} ${match.path}`,
        });
        continue;
      }

      if (!oldOp && !newOp) continue;

      if (!oldOp.deprecated && newOp.deprecated) {
        changes.push({
          severity: "non-breaking",
          code: "endpoint-deprecated",
          method: M,
          path: match.path,
          location: `${M} ${match.path}`,
          message: `Endpoint ${M} ${match.path} marked as deprecated`,
        });
      }

      // Parameters diff
      const oldParams = getParamMap(oldPathItem, oldOp);
      const newParams = getParamMap(newPathItem, newOp);

      for (const [key, oldP] of oldParams.entries()) {
        const newP = newParams.get(key);
        if (!newP) {
          changes.push({
            severity: oldP.in === "path" ? "breaking" : "non-breaking",
            code: "param-removed",
            method: M,
            path: oldPath,
            location: `param(${oldP.in}:${oldP.name})`,
            message: `Removed ${oldP.in} parameter '${oldP.name}'`,
          });
          continue;
        }

        const wasReq = oldP.required === true || oldP.in === "path";
        const isReq = newP.required === true || newP.in === "path";
        if (!wasReq && isReq) {
          changes.push({
            severity: "breaking",
            code: "param-became-required",
            method: M,
            path: oldPath,
            location: `param(${newP.in}:${newP.name})`,
            message: `Parameter '${newP.name}' (${newP.in}) became required`,
          });
        } else if (wasReq && !isReq) {
          changes.push({
            severity: "non-breaking",
            code: "param-made-optional",
            method: M,
            path: oldPath,
            location: `param(${newP.in}:${newP.name})`,
            message: `Parameter '${newP.name}' (${newP.in}) became optional`,
          });
        }

        diffSchemas(oldP.schema, newP.schema, {
          direction: "request",
          location: `param(${newP.in}:${newP.name})`,
          method: M,
          path: oldPath,
          changes,
        });
      }

      for (const [key, newP] of newParams.entries()) {
        if (oldParams.has(key)) continue;
        const isReq = newP.required === true || newP.in === "path";
        changes.push({
          severity: isReq ? "breaking" : "non-breaking",
          code: isReq ? "param-required-added" : "param-optional-added",
          method: M,
          path: match.path,
          location: `param(${newP.in}:${newP.name})`,
          message: `Added ${isReq ? "required" : "optional"} ${newP.in} parameter '${newP.name}'`,
        });
      }

      // Request body diff
      const oldBody = oldOp.requestBody;
      const newBody = newOp.requestBody;
      if (!oldBody && newBody?.required) {
        changes.push({
          severity: "breaking",
          code: "request-body-became-required",
          method: M,
          path: oldPath,
          location: "requestBody",
          message: "Added required requestBody",
        });
      } else if (oldBody && newBody) {
        if (!oldBody.required && newBody.required) {
          changes.push({
            severity: "breaking",
            code: "request-body-became-required",
            method: M,
            path: oldPath,
            location: "requestBody",
            message: "requestBody became required",
          });
        }
        const oldContent = oldBody.content || {};
        const newContent = newBody.content || {};
        for (const mediaType of Object.keys(oldContent)) {
          if (!newContent[mediaType]) {
            changes.push({
              severity: "breaking",
              code: "request-media-type-removed",
              method: M,
              path: oldPath,
              location: `requestBody[${mediaType}]`,
              message: `Removed accepted request media type '${mediaType}'`,
            });
            continue;
          }
          diffSchemas(oldContent[mediaType]?.schema, newContent[mediaType]?.schema, {
            direction: "request",
            location: `requestBody[${mediaType}]`,
            method: M,
            path: oldPath,
            changes,
          });
        }
      }

      // Responses diff
      const oldRes = oldOp.responses || {};
      const newRes = newOp.responses || {};
      for (const status of Object.keys(oldRes)) {
        if (!newRes[status]) {
          changes.push({
            severity: status.startsWith("2") ? "breaking" : "non-breaking",
            code: "response-status-removed",
            method: M,
            path: oldPath,
            location: `response[${status}]`,
            message: `Removed response status '${status}'`,
          });
          continue;
        }
        const oldContent = oldRes[status]?.content || {};
        const newContent = newRes[status]?.content || {};
        for (const mediaType of Object.keys(oldContent)) {
          if (!newContent[mediaType]) {
            changes.push({
              severity: "breaking",
              code: "response-media-type-removed",
              method: M,
              path: oldPath,
              location: `response[${status}][${mediaType}]`,
              message: `Removed response media type '${mediaType}' for status ${status}`,
            });
            continue;
          }
          diffSchemas(oldContent[mediaType]?.schema, newContent[mediaType]?.schema, {
            direction: "response",
            location: `response[${status}][${mediaType}]`,
            method: M,
            path: oldPath,
            changes,
          });
        }
      }

      for (const status of Object.keys(newRes)) {
        if (!oldRes[status]) {
          changes.push({
            severity: "non-breaking",
            code: "response-status-added",
            method: M,
            path: match.path,
            location: `response[${status}]`,
            message: `Added response status '${status}'`,
          });
        }
      }
    }
  }

  // Newly added paths
  for (const [newPath, newPathItem] of Object.entries(newPaths)) {
    const norm = normalizePath(newPath);
    if (matchedNewNorms.has(norm)) continue;
    for (const method of HTTP_METHODS) {
      if (newPathItem?.[method]) {
        changes.push({
          severity: "non-breaking",
          code: "endpoint-added",
          method: method.toUpperCase(),
          path: newPath,
          location: `${method.toUpperCase()} ${newPath}`,
          message: `Added new endpoint ${method.toUpperCase()} ${newPath}`,
        });
      }
    }
  }

  const breaking = changes.filter((c) => c.severity === "breaking");
  const nonBreaking = changes.filter((c) => c.severity === "non-breaking");

  return {
    hasBreaking: breaking.length > 0,
    summary: {
      total: changes.length,
      breaking: breaking.length,
      nonBreaking: nonBreaking.length,
    },
    breaking,
    nonBreaking,
    changes,
  };
}

export function formatDiffText(result) {
  const lines = [];
  lines.push(`OpenAPI Diff Summary: ${result.summary.breaking} breaking, ${result.summary.nonBreaking} non-breaking (${result.summary.total} total)`);
  lines.push("");

  if (result.changes.length === 0) {
    lines.push("No contract changes detected.");
    return lines.join("\n");
  }

  const rows = [
    ["SEVERITY", "ENDPOINT", "CODE", "DETAIL"],
    ...result.changes.map((c) => [
      c.severity === "breaking" ? "BREAKING" : "ADDITIVE",
      `${c.method} ${c.path}`,
      c.code,
      c.message,
    ]),
  ];

  const widths = [0, 1, 2].map((col) => Math.max(...rows.map((r) => r[col].length)));
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    lines.push(
      `${r[0].padEnd(widths[0])}  ${r[1].padEnd(widths[1])}  ${r[2].padEnd(widths[2])}  ${r[3]}`
    );
    if (i === 0) {
      lines.push(widths.map((w) => "-".repeat(w)).join("  ") + "  " + "-".repeat(32));
    }
  }

  return lines.join("\n");
}

export function formatDiffMarkdown(result) {
  const lines = [];
  const badge = result.hasBreaking ? "BREAKING CHANGES DETECTED" : "NO BREAKING CHANGES";
  lines.push(`## OpenAPI Contract Diff — ${badge}`);
  lines.push("");
  lines.push(`- **Breaking:** ${result.summary.breaking}`);
  lines.push(`- **Non-Breaking / Additive:** ${result.summary.nonBreaking}`);
  lines.push(`- **Total Changes:** ${result.summary.total}`);
  lines.push("");

  if (result.changes.length === 0) {
    lines.push("_No contract differences found._");
    return lines.join("\n");
  }

  lines.push("| Severity | Endpoint | Rule | Detail |");
  lines.push("| --- | --- | --- | --- |");
  for (const c of result.changes) {
    const sev = c.severity === "breaking" ? "**BREAKING**" : "Additive";
    lines.push(`| ${sev} | \`${c.method} ${c.path}\` | \`${c.code}\` | ${c.message.replace(/\|/g, "\\|")} |`);
  }
  return lines.join("\n");
}
