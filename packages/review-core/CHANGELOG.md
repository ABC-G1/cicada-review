# Changelog

## 0.1.0 — 2026-12-25

- Initial release: `createReviewGate` (recordChange / trackToolCall / onTurnEnd / parseVerdict / getState / clear).
- Built-in extraction for write, edit, multi_edit, apply_patch, delete and shell tools; custom `extractChanges`.
- Bounded directory expansion, per session+turn batching, dedupe, `maxFiles`/`maxDepth`, `maxReviewsPerTurn`.
- Localized (en default / zh) reminder and review prompt with strict JSON verdict contract.
- Tolerant `parseVerdict`, `mergeVerdicts`/`merge`, pluggable `verdictParser`, `ignore`, `isReviewable`, `promptLocale`, `attentionHints`.
- Read-only `gitChangedFiles` (status / since ref / fingerprint baseline) and `bin/cicada-review.cjs` (`--help`, `scan [--cwd] [--since] [--json] [--reminder]`).
- Zero runtime dependencies; Node.js >= 18; CommonJS.
