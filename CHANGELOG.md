# Changelog

## 1.1.0 (2026-12-26)

- Large, heavily cross-referenced specs no longer run out of memory. Stripe's 6.6 MB spec validates in about a second.
- YAML is now parsed by the `yaml` package. Folded `$ref` values, `#` headings inside block text and multi-line strings used to be read incorrectly.
- Runs without cloning: `npx github:AI-GrandFather/api-contract-fuzzer`.

## 1.0.0 (2026-12-25)

- First release.
