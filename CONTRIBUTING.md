# Contributing to api-contract-fuzzer

Contributions are welcome. Keep the project aligned with its core principles:

1. **Zero external dependencies**: Everything runs on standard Node.js 20+ built-in APIs (`node:http`, `node:fs`, `fetch`, etc.). Do not add npm runtime dependencies.
2. **Pure ESM**: All source files use `.mjs` ES modules.
3. **Deterministic tests**: Every new feature or bug fix must include a test in `test/run.mjs` and pass `npm test` with zero hanging handles.
4. **Small, focused PRs**: Keep diffs tight, readable, and free of boilerplate.

## Running Locally

```bash
npm test
node bin/api-fuzzer.mjs --help
```
