# cicada-review

**Automatic code-review reminders for AI coding agents — two editions, one repository.**

`cicada-review` watches what an agent changed during a turn and, when code changed, nudges the agent (or your host integration) to review it. It is deliberately a **reminder gate**, not an autonomous reviewer: it does not spawn reviewers, does not block a turn by itself, and does not claim a review happened. The agent decides whether to review, how deeply, and reports the verdict to the user.

## Two editions

| Edition | Directory | Who it is for | Entry point |
|---|---|---|---|
| **Host-agnostic framework** | [`packages/review-core`](packages/review-core/) | Any Node.js agent runtime / custom loop / CLI / Git workflow | `cicada-review-core` (library) + `cicada-review scan` CLI |
| **DSH plugin** | [`packages/dsh-review-on-turn`](packages/dsh-review-on-turn/) | DeepSeek Harness (DSH) desktop / CLI profiles | `dsh-review-on-turn` plugin |

Both editions share the same product decisions learned in production:

- **Remind, don't review.** The plugin/gate records and reports; the model decides whether a review is worth doing. No hidden subagent dispatch, no blocking wait.
- **Batch by turn, not by tool call.** Five edits in one turn produce one reminder; a turn that only touched docs/data is silent.
- **Ignore generated noise.** `.git/`, `node_modules/`, `build-cache/`, `.debug/`, `.cache/`, `__pycache__/`, `coverage/`, `.review-*` and binary/unreviewable artifacts never reach the reminder.
- **Self-steer guard.** A reminder can trigger an extra agent step; `maxReviewsPerTurn` (default 2) prevents an endless reminder → edit → reminder loop.
- **Stated limits, no fake green.** Prompts declare truncation; tests cover negative paths and the real integration rather than only self-reported flags.
- **Optional attention hints.** Mistakes/common errors and experience summaries can be attached through a generic interface in the framework, or configured in the DSH plugin; missing stores safely omit the section.

## Quickstart — generic framework

```bash
cd packages/review-core
npm test                      # unit/integration tests (Node >= 18, zero dependencies)
node bin/cicada-review.cjs --help
node bin/cicada-review.cjs scan --cwd /path/to/repo
```

```js
const { createReviewGate } = require('cicada-review-core')

const gate = createReviewGate({ workspace: process.cwd() })
// After every tool call in your agent loop:
// gate.trackToolCall({ name: 'edit_file', input: { path: 'src/a.js', ... }, output: { ok: true } })

// When a turn is about to end:
const decision = gate.onTurnEnd({
  sessionId, turnId,
  steer: (reminder) => agent.steer(reminder), // or send a notification / queue a review step
})
// decision.action is 'silent' or 'remind'; reminder carries changed files + review prompt
```

See [`packages/review-core/README.md`](packages/review-core/README.md) for the full API, change extractors, filtering, prompts, verdict parsing and integration examples.

## Quickstart — DSH plugin

Copy or link `packages/dsh-review-on-turn` into a DSH profile as a local plugin row (`name: dsh-review-on-turn`), then enable it. The plugin hooks `tools/post-execute` to record what changed and `agent/turn-stopping` to steer the reminder into the next step. It requires no private data; optional hints are omitted when their files are absent.

```yaml
dsh-review-on-turn:
  enabled: true
  maxReviewsPerTurn: 2
  maxFiles: 30
  maxDepth: 4
```

Run its checks:

```bash
cd packages/dsh-review-on-turn
node verify.cjs
node verify-delimiter.cjs
```

See [`packages/dsh-review-on-turn/README.md`](packages/dsh-review-on-turn/README.md) for the DSH version, compatibility notes, configuration and the design history (what failed and why it was removed).

## Repository layout

```text
packages/
  review-core/            host-agnostic framework (library + CLI)
  dsh-review-on-turn/     DeepSeek Harness adapter plugin
```

## Security & privacy

- No network calls, no credential access, no secret reading.
- The gates only read file metadata/content needed to summarize a change and never upload it.
- Reminders are plain data/markdown passed to your host callback; nothing is written to disk unless your integration chooses to log it.
- This project is a reminder mechanism, not a security scanner or a guarantee that reviewed code is correct.

## Status

0.1.x / 1.0.x: initial open-source extraction. Both editions are verified independently from the target host: framework tests need only Node.js >= 18; the DSH plugin's verify scripts load the plugin and run its pure-function/contract checks without a DSH profile.

## License

MIT © 2026 ABC-G1. See [LICENSE](LICENSE).
