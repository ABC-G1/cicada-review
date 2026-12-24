# cicada-review-core

Host-agnostic, zero-dependency auto-review **reminder** framework for agent frameworks (Node.js >= 18, CommonJS).

It answers one question at the end of an agent turn: *"did this turn change code, and if so, what should the agent look at before claiming it is done?"*

The gate **only records changes and produces reminders**:

- it does **not** run a reviewer, spawn subagents, or steer/block a turn by itself (you pass `steer` / `notify` callbacks and decide what to do with them);
- it does **not** write files or execute commands;
- it does **not** depend on DSH, LangGraph, or any other host, and it has no private paths.

The design follows the hard-won lessons of the DSH `review-on-turn` plugin: reminders (not blocking reviews), batching per session+turn, a `maxReviewsPerTurn` self-steer guard, truncation that is *declared* in the prompt, and a tolerant verdict parser.

## Quickstart

```js
const { createReviewGate } = require('cicada-review-core');

const gate = createReviewGate({ cwd: process.cwd(), maxFiles: 30, maxReviewsPerTurn: 2 });

// 1) In your tool-execution hook: record every tool call that may modify files.
gate.trackToolCall({
  name: 'edit',
  input: { file_path: 'src/auth.js', old_string: 'return true', new_string: 'return false' },
  output: { isError: false },
  sessionId: 'session-1',
  turnId: 7,
});

// 2) At the end of the turn: ask for a decision and deliver the reminder yourself.
const result = gate.onTurnEnd({
  sessionId: 'session-1',
  turnId: 7,
  steer: (text) => agent.injectUserMessage(text),
  notify: (payload) => log(payload.total),
});

if (result.reminded) {
  // result.reminder -> short Chinese/English reminder listing the changed files
  // result.prompt   -> full review prompt with diffs and the strict JSON output contract
  // result.changes  -> structured summary [{ file, tool, source, editIndex, hasBefore, hasAfter, shellCommand, deleted }]
}
```

No code changes in the turn (or only docs/data) -> `{ reminded: false, reason: 'no_code_changes' }` and neither callback is called.

## API

### `createReviewGate(options)`

| Option | Default | Meaning |
|---|---|---|
| `cwd` | `process.cwd()` | Base directory for resolving relative paths. |
| `maxFiles` | `30` | Max changes listed in one reminder/prompt. Overflow is **always** reported (`overflow`, `overflowFiles`, and a warning inside the prompt). |
| `maxDepth` | `4` | Directory expansion depth (see `expandDirs`). Directories deeper than this or beyond the count limit are surfaced as directory entries and counted in `unexpanded`. |
| `maxReviewsPerTurn` | `2` | Max reminders per `sessionId+turnId`. After that `onTurnEnd` returns `reason: 'max_reviews_reached'` without reminding. This is the self-steer loop guard. |
| `ignore` | `[]` | Extra ignore policy: `RegExp`, substring (slash-normalized, case-insensitive), or `(file, change) => boolean`, or an array of them. Runs **in addition** to the default classifier. A throwing predicate never hides a file. |
| `isReviewable` | `isReviewable` | Replaces the default classifier `(file) => boolean`. |
| `extractChanges` | built-in | Custom tool-call extractor `(toolCall, { cwd }) => change \| change[] \| null \| undefined`. `undefined` falls back to the built-in extractor, `null`/`[]` suppresses the call. |
| `promptLocale` | `'en'` | `'en'`, `'zh'`, or `({ sessionId, turnId, total, listed, changes }) => 'en' \| 'zh'`. Applies to reminder and review prompt. |
| `verdictParser` | `parseVerdict` | Replaces the verdict parser (`(text, ctx) => report`). Use it through `gate.parseVerdict(text)`. |
| `attentionHints` | none | Generic hints: string, string[], or an object of arrays (`{ errors: [...], experience: [...] }`), or a function returning any of those. Normalized and rendered into the prompt and reminder. Throwing or async values never break the reminder. No private storage is bound. |
| `git` | `false` | `true`: when a turn contains shell-write calls, discover the changed files with `git status` (fingerprint baseline per session) and list them instead of the raw command. Function: `({ cwd, sessionId, turnId, commands }) => string[] \| null`. |
| `onError` | none | `({ context, error }) => void` for swallowed internal errors (extractor, git, locale, hints). |

Gate methods:

- `gate.recordChange(file, { source?, tool?, before?, after?, shellCommand?, sessionId?, turnId?, editIndex?, deleted? })`
  Records one change directly. `sessionId`/`turnId` default to `'default'`. Returns `{ recorded: true, change }` or `{ recorded: false, duplicate: true }`. Throws `TypeError` on an invalid file path.
- `gate.trackToolCall({ name, input, output?, isError?, sessionId?, turnId? })`
  Extracts and records changes from a tool call. Never throws; returns `{ recorded, duplicates, changes, sessionId, turnId }`. Calls with `isError === true` (top level or `output.isError`) are ignored.
- `gate.onTurnEnd({ sessionId?, turnId?, steer?, notify?, signal? })`
  Cleans the batch for that session+turn first, then decides. Returns:
  - reminded: `{ reminded: true, reason: 'ok', review: { index, limit }, total, listed, overflow, unexpanded, ignored, duplicates, locale, changes, files, reminder, prompt, attentionHints }` (plus `overflowFiles`, `hintsError`, `delivery.steerError`/`notifyError` when relevant)
  - silent: `{ reminded: false, reason: 'no_code_changes' | 'max_reviews_reached' | 'aborted', ... }`
  `steer(reminderText, result)` and `notify(result)` are optional; exceptions thrown by them are captured in `result.delivery` and never escape.
  `signal.aborted === true` skips the reminder without consuming quota.
- `gate.parseVerdict(text)` — uses the configured `verdictParser`, always returns `{ verdict, reason, findings }`.
- `gate.getState()` — `{ cwd, batches: [...], reviews: [...], stats }` snapshot (useful for debugging/tests).
- `gate.clear()` — drop all pending batches, counters and git baselines.

Batching: state is keyed by `sessionId + '\0' + turnId`. Sessions and turns are isolated; `onTurnEnd` removes the batch immediately (so a repeated or concurrent call never replays it). Review counters live separately so a steered continuation in the **same** turn is still bounded by `maxReviewsPerTurn`; they are kept in a bounded map (old entries are pruned) and cleared by `gate.clear()`. A silent step (no reviewable changes) never consumes quota, and a turn that never reminded has no counter.

### Default change extraction

Tool names are matched case-insensitively (`write`, `edit`, `apply_patch`, `multi_edit`, shell tools). Aliases:

| Kind | Tool names | Input |
|---|---|---|
| Write | `write`, `write_file`, `create_file`, `write_text_file`, `write_file_content` | `file_path` etc. + `content`/`text`/`contents` |
| Edit | `edit`, `edit_file`, `str_replace`, `str_replace_editor`, `replace_in_file`, `patch_file` | file + `old_string`/`old_str`/`oldText`/`before` and `new_string`/`new_str`/`newText`/`content`/`after` |
| Multi edit | `multi_edit`, `multiedit`, `multi_replace` | file + `edits: [{ old_string, new_string }, ...]` |
| Patch | `apply_patch` | `patch`/`diff`/`input` text with `*** Add File:`, `*** Update File:`, `*** Delete File:`, `*** Move to:` (or the input string itself) |
| Delete | `delete_file`, `remove_file` | file |
| Shell | `pwsh`, `powershell`, `shell`, `bash`, `sh`, `zsh`, `run_code`, `code`, `exec`, `command`, `terminal`, `run_shell` | `command`/`code`/`script`/`text`/`cmd`; recorded only when `looksLikeShellWrite(text)` is true |

Every edit is kept as its own change (never merged into a synthetic "before..after" pair). Exact duplicate records (same file + shell command + before + after) are dropped and counted. Different edits to the same file get `editIndex` 1, 2, ... . Paths are resolved against `cwd`.

`extractChangesFromToolCall(toolCall, { cwd })` is exported for standalone use.

### Reviewable filter

`isReviewable(file)` returns true for source/config files and false for docs/data/binaries and generated directories:

- ignored path segments (anywhere in the path, case-insensitive): `.git`, `node_modules`, `.debug`, `build-cache`, `.cache`, `__pycache__`, `coverage`, `.nyc_output`, `.pytest_cache`, `.mypy_cache`, `.turbo`, `.parcel-cache`, `.venv`, `venv`, `.next`, `.nuxt`, `dist`, `vendor`, and any `.review-*`;
- always reviewed: `package.json`, lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `cargo.lock`, `poetry.lock`, `uv.lock`, `pipfile.lock`, `gemfile.lock`, `composer.lock`), `tsconfig.json`, `jsconfig.json`, `pyproject.toml`, `requirements.txt`, `go.mod`, `cargo.toml`, `README.md`, `AGENTS.md`, ...;
- config-like `.json/.toml/.yaml/.yml` whose name matches `config|settings|tsconfig|jsconfig|eslint|prettier|babel|manifest|openapi` are reviewed;
- extensionless files (Makefile, Dockerfile) are reviewed;
- docs (`.md` except README/AGENTS), `.txt`, data (`.json` non-config, `.csv`, `.parquet`), images, binaries, archives, lock files and model weights are not;
- fail-safe: on any internal error the answer is `true` (review rather than silently skip).

### `reviewPrompt(changes, workspace, totalCount, { locale, attentionHints })`

Pure. Renders the independent-reviewer prompt: scope limits (read/grep allowed, no whole-repo audit), workspace, the changes (before/after/command, clipped to 4000/8000/4000 characters with `…[truncated]`), attention hints, review focus, and the strict output contract:

```json
{"verdict":"pass|fail|no_code","reason":"one-sentence summary","findings":[{"severity":"high|medium|low","file":"path","problem":"what is wrong","fix":"how to fix"}]}
```

If `totalCount > changes.length`, the prompt explicitly states that only the first N are listed and that the verdict covers those only.

### `createReminder({ changes, total, unexpanded, locale, attentionHints })`

Pure. Builds the short reminder text:

```
[Review reminder] 2 code-related change(s) modified since the last reminder:

- `/repo/src/auth.js`
- `/repo/src/util.js` (edit #2)

**Whether to review is your call** — ...
```

It also reminds the agent to recall lessons first, to log real defects in its mistake ledger, and to fix real defects instead of only reporting them. Truncated lists and unexpanded directories are **declared** in the text.

### Verdicts

- `parseVerdict(text)` -> `{ verdict, reason, findings }`; tolerant, never throws:
  1. whole text JSON;
  2. any fenced ```json block (all of them, in order);
  3. substring starting at each `{` (from the last backwards);
  4. lenient extraction of `"verdict"` plus `reason`/`findings` when a bare double quote broke the JSON;
  5. natural language `结论：pass` / `verdict: fail`;
  6. fallback `{ verdict: 'unparsed', reason: raw.slice(0, 400), findings: [] }`.
  `verdict` is normalised to `pass | fail | no_code | unparsed`.
- `mergeVerdicts(reports)` (alias `merge`): combines reports; precedence `fail > unparsed > pass > no_code`; concatenates reasons and de-duplicates findings.
- `normalizeVerdict`, `normalizeReport` are exported for custom parsers.

### Git helpers

- `gitChangedFiles(dir, { since?, baseline?, baselineKey? })`
  Read-only. Without `since`: parses `git status --porcelain -z --untracked-files=normal` (handles renames NUL fields). With `since`: `git diff --name-only -z --diff-filter=ACMR <ref>`. Returns absolute paths (possibly empty), or `null` when git cannot answer. With `baseline` (a `Map`) + `baselineKey`, only files whose `contentFingerprint` changed since the previous call are returned.
- `repoRootOf(dir)`, `contentFingerprint(file)` are exported too.

### Other exports

`expandDirs(entries, maxDepth, limit)` -> `{ files, skipped }` (bounded directory expansion), `looksLikeShellWrite(text, depth?)`, `stripLiterals`, `nestedPayloads`, `changeOf(exec)`, `renderChange(change, { locale })`, `normalizeAttentionHints`, plus constants `MUTATING_TOOLS`, `SHELL_TOOLS`, `UNREVIEWABLE_EXTENSIONS`, `REVIEWABLE_ALWAYS`, `IGNORED_PATH_SEGMENTS`, `CONFIG_NAME_HINT`, `DEFAULTS`, `VERSION`.

`looksLikeShellWrite` is a *heuristic* text classifier (anchored write verbs, stripped-literal patterns, nested `bash -c`/`python -c` payloads, Python `open(..., 'w')`). It never executes anything. Known limitation: unquoted search patterns such as `rg Set-Content src` are classified as writes (over-review, never under-review). Redirects like `echo x > file` are not detected by the default patterns — register custom `extractChanges` or `ignore` policy if your agent uses those heavily.

## Integration examples

### Generic JS agent loop

```js
const gate = createReviewGate({ cwd: workspace, promptLocale: 'en' });

async function onToolResult(call) {
  gate.trackToolCall({ name: call.name, input: call.input, output: call.output, sessionId: call.sessionId, turnId: call.turnId });
}

async function beforeTurnEnds(turn) {
  const res = gate.onTurnEnd({
    sessionId: turn.sessionId,
    turnId: turn.turnId,
    signal: turn.abortSignal,
    steer: (text) => turn.queueUserMessage(text),      // inject as the next user message
    notify: (payload) => metrics.count('review_reminders', payload.total),
  });
  if (res.reminded) await turn.continueWith(res.reminder); // or just surface it to the user/model
}
```

### LangGraph-like node

```js
// state: { sessionId, turnId, toolResults, messages }
async function reviewReminderNode(state) {
  for (const r of state.toolResults) {
    gate.trackToolCall({ ...r, sessionId: state.sessionId, turnId: state.turnId });
  }
  const res = gate.onTurnEnd({ sessionId: state.sessionId, turnId: state.turnId });
  return res.reminded ? { messages: [...state.messages, { role: 'user', content: res.reminder }] } : {};
}
// for autonomous loops, use the prompt with a dedicated reviewer node:
// const res = gate.onTurnEnd({ sessionId, turnId });
// if (res.reminded) await reviewerNode(res.prompt);  // verdict = gate.parseVerdict(out)
```

### Shell hook idea

```sh
# after an agent turn, inside a git repository:
npx cicada-review scan --cwd . --json --reminder
```

### Pluggable policies

```js
const gate = createReviewGate({
  cwd: repo,
  maxFiles: 10,
  ignore: [/generated\//i, (file) => file.endsWith('.snap')],
  isReviewable: (file) => /\.(ts|tsx)$/.test(file) && !file.includes('node_modules'),
  extractChanges: (call) => call.name === 'deploy_file'
    ? { file: call.input.remotePath, tool: 'deploy_file', before: null, after: call.input.body }
    : undefined, // fall back to built-in extraction for everything else
  promptLocale: ({ total }) => (total > 5 ? 'en' : 'zh'),
  verdictParser: (text) => ({ verdict: /APPROVE/.test(text) ? 'pass' : 'fail', reason: '', findings: [] }),
  attentionHints: () => ({ errors: readRecentMistakes(), experience: readRecentLessons() }),
  git: true,
});
```

## CLI

```
cicada-review scan [--cwd <dir>] [--since <ref>] [--json] [--reminder]
                   [--max-files <n>] [--max-depth <n>] [--locale en|zh]
cicada-review --help
```

- Prints reviewable files changed in the git working tree (absolute paths, one per line).
- `--since <ref>`: use `git diff <ref>` instead of working-tree status.
- `--json`: `{ ok, cwd, since, total, listed, overflow, unexpanded, reviewable: [...] }`.
- `--reminder`: adds `reminder` (and `reviewPrompt` + `locale` in JSON mode); in text mode prints the reminder after the file list.
- Exit codes: `0` ok, `2` usage error or git unavailable.
- The CLI **only reads** git metadata. It never writes files, never runs a reviewer, never modifies the repository.

## Safety boundary

| Does | Does not |
|---|---|
| Listen to the host's tool-call stream via `trackToolCall` / `recordChange` | Execute tools or commands |
| Heuristically classify shell snippets as write-like | Run them or inspect the filesystem for side effects (unless `git: true`) |
| Produce reminder + prompt text and structured summaries | Spawn a reviewer/subagent, block a turn, or loop by itself |
| Count reminders per session+turn and stop reminding at the limit | Mutate agent state, files or memory stores |
| Read `.gitignore`-independent repo status in the CLI | Commit, stage, or touch working-tree files |

**It does not perform the review — it only reminds.** The host decides whether to review, which reviewer to use, and what to do with the verdict.

## Tests

```sh
node --test
# or: npm test
# or explicitly: node --test test/review-core.test.cjs
```

The suite covers classification, ignored directories, extraction (write/edit/multi_edit/apply_patch/shell), shell-write heuristics, directory expansion limits, batching/dedupe/session isolation, turn cleanup, `maxReviewsPerTurn`, truncation declarations, locales, custom policies, attention hints, verdict parsing/merging, git helpers in a temporary repository, and the CLI (help, scan, `--json --reminder`, `--since`, failure exit codes).

## License

MIT
