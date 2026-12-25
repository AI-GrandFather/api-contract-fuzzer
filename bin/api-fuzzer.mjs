#!/usr/bin/env node
// api-contract-fuzzer CLI — validate, diff, mock, and fuzz OpenAPI 3.0/3.1 specs.
import { writeFileSync } from "node:fs";
import {
  loadSpecFile,
  validateOpenApiStructure,
  diffSpecs,
  formatDiffText,
  formatDiffMarkdown,
  createMockServer,
  fuzzApi,
  toSarif,
  formatFuzzText,
} from "../src/index.mjs";

const VERSION = "1.0.0";

function printHelp() {
  console.log(`api-fuzzer v${VERSION} — Zero-dependency OpenAPI 3.0/3.1 diff, mock, and contract fuzzer

Usage:
  api-fuzzer validate <spec> [--json]
  api-fuzzer diff <oldSpec> <newSpec> [--markdown] [--json] [--fail-on-breaking]
  api-fuzzer mock <spec> [--port 3898] [--host 127.0.0.1] [--seed 42]
  api-fuzzer fuzz <spec> --base-url <url> [--seed 42] [--sarif <path>] [--json] [--fail-on high|medium|low] [--header "Key: Val"] [--timeout 5000]

Options:
  -h, --help      Show this help message
  -v, --version   Show version
`);
}

function parseArgs(argv) {
  const positionals = [];
  const flags = { header: [] };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") flags.help = true;
    else if (arg === "-v" || arg === "--version") flags.version = true;
    else if (arg === "--json") flags.json = true;
    else if (arg === "--markdown") flags.markdown = true;
    else if (arg === "--fail-on-breaking") flags.failOnBreaking = true;
    else if (arg === "--no-adversarial") flags.noAdversarial = true;
    else if (arg === "--no-stateful") flags.noStateful = true;
    else if (arg === "--port" && argv[i + 1]) flags.port = Number(argv[++i]);
    else if (arg === "--host" && argv[i + 1]) flags.host = argv[++i];
    else if (arg === "--seed" && argv[i + 1]) flags.seed = Number(argv[++i]);
    else if (arg === "--base-url" && argv[i + 1]) flags.baseUrl = argv[++i];
    else if (arg === "--sarif" && argv[i + 1]) flags.sarif = argv[++i];
    else if (arg === "--fail-on" && argv[i + 1]) flags.failOn = argv[++i].toLowerCase();
    else if (arg === "--timeout" && argv[i + 1]) flags.timeout = Number(argv[++i]);
    else if (arg === "--header" && argv[i + 1]) flags.header.push(argv[++i]);
    else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  return { command: positionals[0], args: positionals.slice(1), flags };
}

function shouldFailOnSeverity(summary, threshold) {
  if (!threshold) return false;
  if (threshold === "high") return summary.high > 0;
  if (threshold === "medium") return summary.high > 0 || summary.medium > 0;
  if (threshold === "low") return summary.totalFindings > 0;
  throw new Error(`Invalid --fail-on value '${threshold}' (expected high, medium, or low)`);
}

async function main() {
  const { command, args, flags } = parseArgs(process.argv.slice(2));

  if (flags.version) {
    console.log(VERSION);
    return;
  }
  if (!command || flags.help) {
    printHelp();
    return;
  }

  if (command === "validate") {
    const specPath = args[0];
    if (!specPath) throw new Error("Usage: api-fuzzer validate <spec>");
    const loaded = loadSpecFile(specPath);
    const result = validateOpenApiStructure(loaded.spec, loaded);
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`OpenAPI ${result.version ?? "unknown"} — ${result.valid ? "VALID" : "INVALID"}`);
      console.log(`Paths: ${result.stats.paths} | Operations: ${result.stats.operations} | Schemas: ${result.stats.schemas} | Circular $refs: ${result.stats.circularRefs}`);
      for (const w of result.warnings) console.log(`  WARN: ${w}`);
      for (const e of result.errors) console.error(`  ERR:  ${e}`);
    }
    if (!result.valid) process.exitCode = 1;
    return;
  }

  if (command === "diff") {
    const [oldPath, newPath] = args;
    if (!oldPath || !newPath) throw new Error("Usage: api-fuzzer diff <oldSpec> <newSpec>");
    const oldLoaded = loadSpecFile(oldPath);
    const newLoaded = loadSpecFile(newPath);
    const result = diffSpecs(oldLoaded.spec, newLoaded.spec);

    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (flags.markdown) {
      console.log(formatDiffMarkdown(result));
    } else {
      console.log(formatDiffText(result));
    }

    if (flags.failOnBreaking && result.hasBreaking) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === "mock") {
    const specPath = args[0];
    if (!specPath) throw new Error("Usage: api-fuzzer mock <spec> [--port 3898] [--seed 42]");
    const loaded = loadSpecFile(specPath);
    const validation = validateOpenApiStructure(loaded.spec, loaded);
    if (!validation.valid) {
      console.error("Spec validation errors:", validation.errors.join("; "));
      process.exitCode = 1;
      return;
    }

    const mock = createMockServer(loaded.spec, { seed: flags.seed ?? 42 });
    const { url } = await mock.start(flags.port ?? 3898, flags.host ?? "127.0.0.1");
    console.log(`Mock server listening at ${url} (seed=${flags.seed ?? 42}, ${validation.stats.operations} operations)`);
    console.log("Press Ctrl+C to stop.");

    const shutdown = async () => {
      await mock.stop();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  if (command === "fuzz") {
    const specPath = args[0];
    if (!specPath || !flags.baseUrl) {
      throw new Error("Usage: api-fuzzer fuzz <spec> --base-url <url> [--seed 42] [--sarif <path>] [--fail-on high|medium]");
    }
    const loaded = loadSpecFile(specPath);
    const headers = {};
    for (const h of flags.header) {
      const idx = h.indexOf(":");
      if (idx > 0) headers[h.slice(0, idx).trim()] = h.slice(idx + 1).trim();
    }

    const report = await fuzzApi(loaded.spec, {
      baseUrl: flags.baseUrl,
      seed: flags.seed ?? 42,
      timeoutMs: flags.timeout ?? 5000,
      headers,
      includeAdversarial: !flags.noAdversarial,
      stateful: !flags.noStateful,
    });

    if (flags.sarif) {
      const sarif = toSarif(report, specPath);
      writeFileSync(flags.sarif, JSON.stringify(sarif, null, 2), "utf8");
    }

    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatFuzzText(report));
      if (flags.sarif) console.log(`\nSARIF 2.1.0 written to ${flags.sarif}`);
    }

    if (shouldFailOnSeverity(report.summary, flags.failOn)) {
      process.exitCode = 1;
    }
    return;
  }

  throw new Error(`Unknown command '${command}'. Run 'api-fuzzer --help' for usage.`);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exitCode = 1;
});
