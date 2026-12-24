'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const rc = require('../index.cjs');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cicada-review.cjs');
const BT = String.fromCharCode(96);
const FENCE = BT + BT + BT;

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cicada-review-' + (prefix || 't') + '-'));
}
function rm(dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }
function withTmp(prefix, fn) {
  const dir = tmpDir(prefix);
  try { return fn(dir); } finally { rm(dir); }
}
function git(cwd, args) {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-C', cwd, ...args], { encoding: 'utf8' });
  return r;
}
function makeRepo() {
  const dir = tmpDir('repo');
  assert.equal(git(dir, ['init', '-q']).status, 0);
  fs.writeFileSync(path.join(dir, 'base.js'), 'const base = 1;\n');
  assert.equal(git(dir, ['add', '-A']).status, 0);
  const c = git(dir, ['commit', '-q', '-m', 'init']);
  assert.equal(c.status, 0, 'git commit failed: ' + c.stderr);
  return dir;
}
function runCli(args, opts = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 30000, ...opts });
}
function listWorkspaceFiles(dir) {
  const out = [];
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.name === '.git') continue;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else out.push(r);
    }
  };
  walk(dir, '');
  return out.sort();
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

test('isReviewable: source and extensionless files are reviewable', () => {
  for (const f of ['src/a.js', 'src/a.ts', 'src/a.tsx', 'src/a.py', 'src/a.go', 'src/a.rs', 'src/a.c', 'src/a.cpp', 'src/a.java', 'src/a.cjs', 'src/a.mjs', 'src/a.sh', 'Makefile', 'Dockerfile', 'tools/run']) {
    assert.equal(rc.isReviewable(f), true, f);
  }
});

test('isReviewable: docs, data and binaries are not reviewable (README/AGENTS contracts stay)', () => {
  for (const f of ['notes.md', 'docs/guide.md', 'data.json', 'data.csv', 'image.png', 'archive.zip', 'model.pt', 'random.lock', 'video.mp4', 'font.woff2', 'app.wasm', 'app.exe', 'trace.log']) {
    assert.equal(rc.isReviewable(f), false, f);
  }
  assert.equal(rc.isReviewable('README.md'), true);
  assert.equal(rc.isReviewable('docs/README.md'), true);
  assert.equal(rc.isReviewable('AGENTS.md'), true);
});

test('isReviewable: config contracts and config-named json files are reviewable', () => {
  for (const f of ['package.json', 'tsconfig.json', 'tsconfig.build.json', 'jsconfig.json', 'eslint.config.js', 'settings.json', 'app.config.yaml', 'openapi.json', 'manifest.json', 'eslintrc.json', 'requirements.txt', 'pyproject.toml', 'go.mod', 'package-lock.json']) {
    assert.equal(rc.isReviewable(f), true, f);
  }
  assert.equal(rc.isReviewable('data/records.json'), false);
  assert.equal(rc.isReviewable('src/custom.toml'), true, 'toml is not in the excluded extension set');
});

test('isReviewable: generated / dependency / cache directories are ignored at any depth and with Windows separators', () => {
  for (const f of ['node_modules/pkg/index.js', '.git/hooks/pre-commit', '.debug/state.cjs', 'build-cache/x.cjs', 'packages/a/build-cache/y.js', '.cache/z.js', 'src/__pycache__/x.pyc', 'coverage/lcov.info', 'coverage/report.js', '.review-abc/state.cjs', 'C:\\repo\\node_modules\\A.JS', 'a/.venv/lib/x.py', 'venv/bin/tool.py', 'dist/bundle.js', 'vendor/x.cjs', 'pkg/node_modules/package.json']) {
    assert.equal(rc.isReviewable(f), false, f);
  }
  assert.equal(rc.isReviewable('src/a.js'), true);
});

test('isReviewable: empty/invalid input fails safe to true', () => {
  assert.equal(rc.isReviewable(''), true);
  assert.equal(rc.isReviewable(null), true);
  assert.equal(rc.isReviewable(undefined), true);
  assert.equal(rc.isReviewable('src/.review-cache/x.js'), false);
});

// ---------------------------------------------------------------------------
// Tool-call extraction
// ---------------------------------------------------------------------------

test('changeOf: accepts file and before/after spelling variants; returns null without a file', () => {
  assert.deepEqual(rc.changeOf({ name: 'edit', arguments: { file_path: 'a.js', old_string: 'x', new_string: 'y' } }), { file: 'a.js', before: 'x', after: 'y', tool: 'edit' });
  assert.deepEqual(rc.changeOf({ name: 'edit', arguments: { path: 'b.js', old_str: 'p', new_str: 'q' } }), { file: 'b.js', before: 'p', after: 'q', tool: 'edit' });
  assert.deepEqual(rc.changeOf({ name: 'write', arguments: { file: 'c.js', content: 'body' } }), { file: 'c.js', before: null, after: 'body', tool: 'write' });
  assert.equal(rc.changeOf({ name: 'edit', arguments: {} }), null);
  assert.equal(rc.changeOf(null), null);
});

test('extract: write tool produces one change with absolute path, content and null before', () => {
  withTmp('write', (dir) => {
    const out = rc.extractChangesFromToolCall({ name: 'write', input: { file_path: 'src/a.js', content: 'export const a = 1;' } }, { cwd: dir });
    assert.equal(out.length, 1);
    assert.equal(out[0].file, path.resolve(dir, 'src/a.js'));
    assert.equal(out[0].before, null);
    assert.equal(out[0].after, 'export const a = 1;');
    assert.equal(out[0].tool, 'write');
  });
});

test('extract: edit variants and multi_edit split into separate changes', () => {
  withTmp('multi', (dir) => {
    const e = rc.extractChangesFromToolCall({ name: 'edit', input: { file_path: 'a.js', old_string: 'a', new_string: 'b' } }, { cwd: dir });
    assert.equal(e[0].before, 'a'); assert.equal(e[0].after, 'b');
    const m = rc.extractChangesFromToolCall({ name: 'multi_edit', input: { file_path: 'b.ts', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] } }, { cwd: dir });
    assert.equal(m.length, 2);
    assert.deepEqual(m.map((x) => [x.before, x.after]), [['a', 'b'], ['c', 'd']]);
  });
});

test('extract: apply_patch parses Add / Update / Delete entries', () => {
  withTmp('patch', (dir) => {
    const patch = [
      '*** Begin Patch',
      '*** Add File: src/new.js',
      '+const n = 1;',
      '+export default n;',
      '*** Update File: src/old.js',
      '@@',
      '-const a = 1;',
      '+const a = 2;',
      '*** Delete File: src/gone.js',
      '*** End Patch',
    ].join('\n');
    const out = rc.extractChangesFromToolCall({ name: 'apply_patch', input: { patch } }, { cwd: dir });
    assert.equal(out.length, 3);
    const added = out.find((c) => c.file.endsWith('new.js'));
    const updated = out.find((c) => c.file.endsWith('old.js'));
    const deleted = out.find((c) => c.file.endsWith('gone.js'));
    assert.equal(added.after, 'const n = 1;\nexport default n;');
    assert.equal(added.before, null);
    assert.ok(updated.after.includes('+const a = 2;'));
    assert.equal(updated.before, null);
    assert.equal(deleted.after, null);
    assert.equal(deleted.deleted, true);
    // string input works too
    const viaString = rc.extractChangesFromToolCall({ name: 'apply_patch', input: '*** Add File: x.js\n+1' }, { cwd: dir });
    assert.equal(viaString.length, 1);
    assert.equal(viaString[0].after, '1');
  });
});

test('extract: shell write is recorded as a shell change; read-only shell commands are not recorded', () => {
  withTmp('shell', (dir) => {
    const w = rc.extractChangesFromToolCall({ name: 'pwsh', input: { command: "Set-Content -Path src/a.js -Value 'x'" } }, { cwd: dir });
    assert.equal(w.length, 1);
    assert.equal(w[0].file, '(shell)');
    assert.equal(w[0].shellCommand, "Set-Content -Path src/a.js -Value 'x'");
    const readOnly = rc.extractChangesFromToolCall({ name: 'pwsh', input: { command: "Get-Content a.js | Select-String 'Remove-Item'" } }, { cwd: dir });
    assert.deepEqual(readOnly, []);
    const nested = rc.extractChangesFromToolCall({ name: 'bash', input: { command: 'bash -c "rm -rf dist"' } }, { cwd: dir });
    assert.equal(nested.length, 1);
    const unrelated = rc.extractChangesFromToolCall({ name: 'web_search', input: { query: 'Set-Content' } }, { cwd: dir });
    assert.deepEqual(unrelated, []);
    const failed = rc.extractChangesFromToolCall({ name: 'write', input: { file_path: 'a.js', content: 'x' }, output: { isError: true } }, { cwd: dir });
    assert.deepEqual(failed, []);
  });
});

test('looksLikeShellWrite: true for write-like snippets (incl. nested payloads and multiline), false for read-only ones', () => {
  for (const t of ['echo hi | tee out.txt', 'git checkout -- src/a.js', 'sed -i s/a/b/ f.js', "python -c \"open('x.txt','w').write('hi')\"", "node -e \"require('fs').writeFileSync('a','b')\"", 'git status\nrm -rf dist', 'eval "npm install"', 'bash -c "rm -rf dist" && bash -c "echo ok"', 'npm install left-pad', 'Remove-Item -Recurse dist']) {
    assert.equal(rc.looksLikeShellWrite(t), true, JSON.stringify(t));
  }
  for (const t of ['', 'git status', 'git diff HEAD', 'cat package.json', "Select-String -Path a.js -Pattern 'Set-Content'", 'rg "Remove-Item" packages/', 'ls -la', 'git log --oneline -5', 'echo hello']) {
    assert.equal(rc.looksLikeShellWrite(t), false, JSON.stringify(t));
  }
  assert.equal(rc.looksLikeShellWrite('rg Set-Content src'), true, 'documented limitation: bare search term is over-classified');
});

// ---------------------------------------------------------------------------
// Gate: recording, batching, reminder content
// ---------------------------------------------------------------------------

test('gate: trackToolCall(write) -> onTurnEnd returns structured state reminder and prompt', () => {
  withTmp('gate-write', (dir) => {
    const gate = rc.createReviewGate({ cwd: dir });
    const rec = gate.trackToolCall({ name: 'write', input: { file_path: 'src/a.js', content: 'export const a = 1;' }, sessionId: 's', turnId: 1 });
    assert.equal(rec.recorded, 1);
    assert.equal(rec.changes[0].file, path.resolve(dir, 'src/a.js'));
    const out = gate.onTurnEnd({ sessionId: 's', turnId: 1 });
    assert.equal(out.reminded, true);
    assert.equal(out.reason, 'ok');
    assert.equal(out.total, 1);
    assert.equal(out.listed, 1);
    assert.equal(out.overflow, 0);
    assert.deepEqual(out.review, { index: 1, limit: 2 });
    assert.equal(out.locale, 'en');
    assert.ok(out.reminder.startsWith('[Review reminder] 1 code-related change(s)'));
    assert.ok(out.reminder.includes(path.resolve(dir, 'src/a.js')));
    assert.ok(out.prompt.includes('You are an independent code reviewer.'));
    assert.ok(out.prompt.includes('export const a = 1;'));
    assert.equal(out.changes[0].file, path.resolve(dir, 'src/a.js'));
    assert.equal(out.changes[0].tool, 'write');
    assert.equal(out.changes[0].hasAfter, true);
    assert.equal(out.files.length, 1);
  });
});

test('gate: same file edited twice keeps both edits with editIndex 1 and 2; reminder marks #2', () => {
  withTmp('gate-edit', (dir) => {
    const gate = rc.createReviewGate({ cwd: dir });
    gate.trackToolCall({ name: 'edit', input: { path: 'src/a.js', old_str: 'x', new_str: 'y' }, sessionId: 's', turnId: 1 });
    gate.trackToolCall({ name: 'edit', input: { file: 'src/a.js', oldText: 'p', newText: 'q' }, sessionId: 's', turnId: 1 });
    const out = gate.onTurnEnd({ sessionId: 's', turnId: 1 });
    assert.equal(out.total, 2);
    assert.deepEqual(out.changes.map((c) => c.editIndex), [1, 2]);
    assert.ok(out.reminder.includes('(edit #2)'));
    assert.ok(out.prompt.includes('Before:'));
    assert.ok(out.prompt.includes('After / current content:'));
    assert.ok(out.prompt.includes('(edit #2)'));
  });
});

test('gate: multi_edit yields two changes and apply_patch routes keep their extracted content', () => {
  withTmp('gate-multi', (dir) => {
    const gate = rc.createReviewGate({ cwd: dir });
    const a = gate.trackToolCall({ name: 'multi_edit', input: { file_path: 'src/b.ts', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] }, sessionId: 's', turnId: 1 });
    assert.equal(a.recorded, 2);
    const patch = '*** Begin Patch\n*** Add File: src/new.js\n+const n = 1;\n*** End Patch';
    const b = gate.trackToolCall({ name: 'apply_patch', input: { patch }, sessionId: 's', turnId: 2 });
    assert.equal(b.recorded, 1);
    const out = gate.onTurnEnd({ sessionId: 's', turnId: 2 });
    assert.equal(out.total, 1);
    assert.ok(out.prompt.includes('const n = 1;'));
    gate.onTurnEnd({ sessionId: 's', turnId: 1 });
  });
});

test('gate: shell-write call surfaces as (shell) change with command in prompt when git is off', () => {
  withTmp('gate-shell', (dir) => {
    const gate = rc.createReviewGate({ cwd: dir });
    gate.trackToolCall({ name: 'pwsh', input: { command: "Set-Content -Path src/a.js -Value 'x'" }, sessionId: 's', turnId: 1 });
    gate.trackToolCall({ name: 'bash', input: { command: 'bash -c "rm -rf dist"' }, sessionId: 's', turnId: 1 });
    gate.trackToolCall({ name: 'pwsh', input: { command: 'git status' }, sessionId: 's', turnId: 1 });
    const out = gate.onTurnEnd({ sessionId: 's', turnId: 1 });
    assert.equal(out.reminded, true);
    assert.equal(out.total, 2);
    assert.ok(out.changes.every((c) => c.file === '(shell)' && c.shellCommand === true));
    assert.ok(out.reminder.includes('(shell command executed)'));
    assert.ok(out.prompt.includes('Shell command executed in this turn:'));
    assert.ok(out.prompt.includes('bash -c "rm -rf dist"'));
  });
});

test('gate: recordChange validates input and records metadata (source, deleted, custom editIndex)', () => {
  withTmp('gate-record', (dir) => {
    const gate = rc.createReviewGate({ cwd: dir });
    assert.throws(() => gate.recordChange(''), TypeError);
    assert.throws(() => gate.recordChange(null), TypeError);
    const r1 = gate.recordChange('src/a.js', { source: 'hook', before: 'old', after: 'new', sessionId: 's', turnId: 1 });
    assert.equal(r1.recorded, true);
    assert.equal(r1.change.source, 'hook');
    assert.equal(r1.change.file, path.resolve(dir, 'src/a.js'));
    const r2 = gate.recordChange('src/gone.js', { source: 'hook', deleted: true, sessionId: 's', turnId: 1 });
    assert.equal(r2.change.deleted, true);
    assert.equal(r2.change.after, null);
    const out = gate.onTurnEnd({ sessionId: 's', turnId: 1 });
    assert.equal(out.total, 2);
    assert.equal(out.changes.find((c) => c.file.endsWith('gone.js')).deleted, true);
    assert.ok(out.prompt.includes('(Content not provided: file path only. Read the file yourself.)'));
  });
});

test('gate: dedupe drops identical repeated records but keeps distinct edits', () => {
  withTmp('gate-dedupe', (dir) => {
    const gate = rc.createReviewGate({ cwd: dir });
    assert.equal(gate.recordChange('src/a.js', { before: 'a', after: 'b', sessionId: 's', turnId: 1 }).recorded, true);
    const dup = gate.recordChange('src/a.js', { before: 'a', after: 'b', sessionId: 's', turnId: 1 });
    assert.equal(dup.recorded, false);
    assert.equal(dup.duplicate, true);
    assert.equal(gate.recordChange('./src/../src/a.js', { before: 'a', after: 'b', sessionId: 's', turnId: 1 }).duplicate, true, 'normalised path also dedupes');
    assert.equal(gate.recordChange('src/a.js', { before: 'b', after: 'c', sessionId: 's', turnId: 1 }).recorded, true);
    assert.equal(gate.trackToolCall({ name: 'write', input: { file_path: 'src/w.js', content: 'x' }, sessionId: 's', turnId: 1 }).recorded, 1);
    assert.equal(gate.trackToolCall({ name: 'write', input: { file_path: 'src/w.js', content: 'x' }, sessionId: 's', turnId: 1 }).recorded, 0);
    const out = gate.onTurnEnd({ sessionId: 's', turnId: 1 });
    assert.equal(out.total, 3);
    assert.deepEqual(out.changes.filter((c) => c.file.endsWith('a.js')).map((c) => c.editIndex), [1, 2]);
    assert.equal(out.duplicates, 0);
    assert.equal(gate.getState().stats.duplicates, 3, 'two recordChange duplicates (incl. normalised path) + one tool duplicate');
  });
});

test('gate: error tool calls and unknown tool names record nothing and stay silent', () => {
  withTmp('gate-error', (dir) => {
    const gate = rc.createReviewGate({ cwd: dir });
    const errCall = gate.trackToolCall({ name: 'write', input: { file_path: 'src/a.js', content: 'x' }, isError: true, sessionId: 's', turnId: 1 });
    assert.equal(errCall.recorded, 0);
    const errOut = gate.trackToolCall({ name: 'edit', input: { file_path: 'src/a.js', new_string: 'y' }, output: { isError: true }, sessionId: 's', turnId: 1 });
    assert.equal(errOut.recorded, 0);
    const unknown = gate.trackToolCall({ name: 'web_search', input: { query: 'Set-Content' }, sessionId: 's', turnId: 1 });
    assert.equal(unknown.recorded, 0);
    const out = gate.onTurnEnd({ sessionId: 's', turnId: 1 });
    assert.equal(out.reminded, false);
    assert.equal(out.reason, 'no_code_changes');
    assert.equal(gate.trackToolCall(null).recorded, 0);
    assert.equal(gate.trackToolCall('nope').recorded, 0);
  });
});

test('gate: maxFiles truncation is declared in reminder and prompt with overflow counts', () => {
  withTmp('gate-maxfiles', (dir) => {
    const gate = rc.createReviewGate({ cwd: dir, maxFiles: 2 });
    const files = ['src/f1.js', 'src/f2.js', 'src/f3.js', 'src/f4.js', 'src/f5.js'];
    for (const f of files) gate.recordChange(f, { after: 'x', sessionId: 's', turnId: 1 });
    const out = gate.onTurnEnd({ sessionId: 's', turnId: 1 });
    assert.equal(out.total, 5);
    assert.equal(out.listed, 2);
    assert.equal(out.overflow, 3);
    assert.equal(out.overflowFiles.length, 3);
    assert.ok(out.reminder.includes('3 more item(s) not listed'));
    assert.ok(out.prompt.includes('5 in total; only the first 2 are listed'));
    assert.ok(out.prompt.includes('3 more item(s) were not listed'));
    assert.equal(out.files.length, 2);
    assert.equal(out.prompt.includes(path.resolve(dir, 'src/f4.js')), false, 'overflow files are not listed in the prompt');
    assert.ok(out.reminder.includes(path.resolve(dir, 'src/f1.js')));
    assert.equal(out.reminder.includes(path.resolve(dir, 'src/f3.js')), false);
  });
});

test('gate: within maxFiles there is no overflow wording', () => {
  withTmp('gate-nooverflow', (dir) => {
    const gate = rc.createReviewGate({ cwd: dir, maxFiles: 5 });
    gate.recordChange('src/a.js', { after: '1', sessionId: 's', turnId: 1 });
    gate.recordChange('src/b.js', { after: '2', sessionId: 's', turnId: 1 });
    const out = gate.onTurnEnd({ sessionId: 's', turnId: 1 });
    assert.equal(out.overflow, 0);
    assert.equal(out.overflowFiles, undefined);
    assert.ok(out.prompt.includes('## Changes (2 in total)'));
    assert.equal(out.prompt.includes('not listed'), false);
  });
});

test('gate: session and turn batches are isolated; ending one leaves the others pending', () => {
  withTmp('gate-isolation', (dir) => {
    const gate = rc.createReviewGate({ cwd: dir });
    gate.recordChange('src/a.js', { after: 'a', sessionId: 's1', turnId: 't1' });
    gate.recordChange('src/b.js', { after: 'b', sessionId: 's2', turnId: 't1' });
    gate.recordChange('src/c.js', { after: 'c', sessionId: 's1', turnId: 't2' });
    gate.recordChange('src/d.js', { after: 'd', sessionId: 's1', turnId: 't1' });
    const pendingKeys = gate.getState().batches.map((b) => b.sessionId + '/' + b.turnId).sort();
    assert.deepEqual(pendingKeys, ['s1/t1', 's1/t2', 's2/t1']);
    const out1 = gate.onTurnEnd({ sessionId: 's1', turnId: 't1' });
    assert.deepEqual(out1.files.map((f) => path.basename(f)), ['a.js', 'd.js']);
    assert.deepEqual(gate.getState().batches.map((b) => b.sessionId + '/' + b.turnId).sort(), ['s1/t2', 's2/t1']);
    const out2 = gate.onTurnEnd({ sessionId: 's2', turnId: 't1' });
    assert.deepEqual(out2.files.map((f) => path.basename(f)), ['b.js']);
    const out3 = gate.onTurnEnd({ sessionId: 's1', turnId: 't2' });
    assert.deepEqual(out3.files.map((f) => path.basename(f)), ['c.js']);
    assert.equal(gate.onTurnEnd({ sessionId: 's1', turnId: 't1' }).reminded, false);
    assert.equal(gate.getState().batches.length, 0);
  });
});

test('gate: maxReviewsPerTurn caps reminders per session+turn and resets for a new turn/session', () => {
  withTmp('gate-loop', (dir) => {
    const gate = rc.createReviewGate({ cwd: dir, maxReviewsPerTurn: 2 });
    const results = [];
    let notified = 0;
    for (let i = 0; i < 3; i++) {
      gate.recordChange('src/a.js', { before: 'v' + i, after: 'w' + i, sessionId: 's1', turnId: 7 });
      results.push(gate.onTurnEnd({ sessionId: 's1', turnId: 7, notify: () => { notified++; } }));
    }
    assert.equal(results[0].reminded, true);
    assert.deepEqual(results[0].review, { index: 1, limit: 2 });
    assert.equal(results[1].reminded, true);
    assert.deepEqual(results[1].review, { index: 2, limit: 2 });
    assert.equal(results[2].reminded, false);
    assert.equal(results[2].reason, 'max_reviews_reached');
    assert.equal(results[2].reviews, 2);
    assert.equal(results[2].limit, 2);
    assert.equal(notified, 2);
    assert.equal(gate.getState().batches.length, 0, 'the over-limit batch is still cleaned');
    gate.recordChange('src/b.js', { after: 'new turn', sessionId: 's1', turnId: 8 });
    assert.equal(gate.onTurnEnd({ sessionId: 's1', turnId: 8 }).review.index, 1);
    gate.recordChange('src/c.js', { after: 'other session', sessionId: 's2', turnId: 7 });
    assert.equal(gate.onTurnEnd({ sessionId: 's2', turnId: 7 }).review.index, 1);
  });
});

test('gate: turn cleanup - repeated end is silent, old changes are not replayed, no-code turns drop their counter', () => {
  withTmp('gate-cleanup', (dir) => {
    const gate = rc.createReviewGate({ cwd: dir });
    gate.recordChange('src/a.js', { after: 'a', sessionId: 's', turnId: 1 });
    const out1 = gate.onTurnEnd({ sessionId: 's', turnId: 1 });
    assert.equal(out1.reminded, true);
    assert.equal(out1.total, 1);
    assert.equal(gate.getState().batches.length, 0);
    const out2 = gate.onTurnEnd({ sessionId: 's', turnId: 1 });
    assert.equal(out2.reminded, false);
    assert.equal(out2.reason, 'no_code_changes');
    gate.recordChange('src/b.js', { after: 'b', sessionId: 's', turnId: 1 });
    const out3 = gate.onTurnEnd({ sessionId: 's', turnId: 1 });
    assert.equal(out3.reminded, true);
    assert.equal(out3.total, 1);
    assert.deepEqual(out3.files.map((f) => path.basename(f)), ['b.js']);
    assert.equal(out3.review.index, 2);
    gate.recordChange('docs/notes.md', { after: 'md', sessionId: 's', turnId: 9 });
    const out4 = gate.onTurnEnd({ sessionId: 's', turnId: 9 });
    assert.equal(out4.reminded, false);
    assert.equal(out4.ignored, 1);
    assert.equal(gate.getState().reviews.some((r) => r.key === 's\u00009'), false, 'no-counter turn is freed');
  });
});

test('gate: silent when there are no code changes (empty or docs/data only); callbacks are not invoked', () => {
  withTmp('gate-silent', (dir) => {
    const gate = rc.createReviewGate({ cwd: dir });
    let calls = 0;
    const steer = () => { calls++; };
    const notify = () => { calls++; };
    const empty = gate.onTurnEnd({ sessionId: 's', turnId: 1, steer, notify });
    assert.equal(empty.reminded, false);
    assert.equal(empty.reason, 'no_code_changes');
    gate.recordChange('docs/notes.md', { after: 'x', sessionId: 's', turnId: 2 });
    gate.recordChange('data/records.json', { after: '{}', sessionId: 's', turnId: 2 });
    gate.recordChange('src/image.png', { after: 'bin', sessionId: 's', turnId: 2 });
    const docs = gate.onTurnEnd({ sessionId: 's', turnId: 2, steer, notify });
    assert.equal(docs.reminded, false);
    assert.equal(docs.reason, 'no_code_changes');
    assert.equal(docs.ignored, 3);
    assert.equal(calls, 0);
    assert.equal(gate.getState().stats.reminders, 0);
  });
});

test('gate: steer receives reminder text, notify receives the structured result', () => {
  withTmp('gate-deliver', (dir) => {
    const gate = rc.createReviewGate({ cwd: dir });
    gate.recordChange('src/a.js', { after: 'x', sessionId: 's', turnId: 1 });
    const steered = [];
    const notified = [];
    const out = gate.onTurnEnd({ sessionId: 's', turnId: 1, steer: (text, res) => steered.push([text, res]), notify: (r) => notified.push(r) });
    assert.equal(steered.length, 1);
    assert.equal(steered[0][0], out.reminder);
    assert.equal(steered[0][1], out);
    assert.equal(notified.length, 1);
    assert.equal(notified[0], out);
    assert.equal(out.delivery, undefined);
  });
});

test('gate: exceptions thrown by steer/notify are captured, not propagated', () => {
  withTmp('gate-deliver-fail', (dir) => {
    const gate = rc.createReviewGate({ cwd: dir });
    gate.recordChange('src/a.js', { after: 'x', sessionId: 's', turnId: 1 });
    const out = gate.onTurnEnd({ sessionId: 's', turnId: 1, steer: () => { throw new Error('steer boom'); }, notify: () => { throw new Error('notify boom'); } });
    assert.equal(out.reminded, true);
    assert.equal(out.delivery.steerError, 'steer boom');
    assert.equal(out.delivery.notifyError, 'notify boom');
  });
});

test('gate: aborted turn is silent, consumes no quota and cleans its batch', () => {
  withTmp('gate-abort', (dir) => {
    const gate = rc.createReviewGate({ cwd: dir });
    gate.recordChange('src/a.js', { after: 'x', sessionId: 's', turnId: 1 });
    let calls = 0;
    const out = gate.onTurnEnd({ sessionId: 's', turnId: 1, signal: { aborted: true }, steer: () => { calls++; }, notify: () => { calls++; } });
    assert.equal(out.reminded, false);
    assert.equal(out.reason, 'aborted');
    assert.equal(calls, 0);
    assert.equal(gate.getState().batches.length, 0);
    assert.equal(gate.getState().reviews.length, 0);
    gate.recordChange('src/a.js', { after: 'x', sessionId: 's', turnId: 1 });
    const again = gate.onTurnEnd({ sessionId: 's', turnId: 1 });
    assert.equal(again.reminded, true);
    assert.equal(again.review.index, 1);
  });
});

// ---------------------------------------------------------------------------
// Policies
// ---------------------------------------------------------------------------

test('gate: custom ignore accepts RegExp, substring and predicate; default classifier still applies', () => {
  withTmp('gate-ignore', (dir) => {
    const gate = rc.createReviewGate({ cwd: dir, ignore: [/generated[\/\\]/i, 'vendored', (file) => file.endsWith('.snap.js')] });
    gate.recordChange('src/a.js', { after: '1', sessionId: 's', turnId: 1 });
    gate.recordChange('src/generated/b.js', { after: '2', sessionId: 's', turnId: 1 });
    gate.recordChange('craft/vendored/c.js', { after: '3', sessionId: 's', turnId: 1 });
    gate.recordChange('src/x.snap.js', { after: '4', sessionId: 's', turnId: 1 });
    gate.recordChange('docs/notes.md', { after: '5', sessionId: 's', turnId: 1 });
    const out = gate.onTurnEnd({ sessionId: 's', turnId: 1 });
    assert.equal(out.total, 1);
    assert.equal(out.ignored, 4);
    assert.deepEqual(out.files.map((f) => path.basename(f)), ['a.js']);
  });
});

test('gate: custom isReviewable replaces the default classifier', () => {
  withTmp('gate-policy', (dir) => {
    const gate = rc.createReviewGate({ cwd: dir, isReviewable: (file) => file.endsWith('.md') });
    gate.recordChange('notes.md', { after: 'docs', sessionId: 's', turnId: 1 });
    gate.recordChange('src/a.js', { after: 'code', sessionId: 's', turnId: 1 });
    const out = gate.onTurnEnd({ sessionId: 's', turnId: 1 });
    assert.equal(out.total, 1);
    assert.deepEqual(out.files.map((f) => path.basename(f)), ['notes.md']);
  });
});

test('gate: custom extractChanges handles new tools, falls back on undefined, suppresses on null', () => {
  withTmp('gate-extract', (dir) => {
    const errors = [];
    const gate = rc.createReviewGate({
      cwd: dir,
      onError: (e) => errors.push(e),
      extractChanges: (call) => {
        if (call.name === 'deploy_artifact') return { file: call.input.remotePath, before: null, after: call.input.body };
        if (call.name === 'suppress_me') return null;
        if (call.name === 'explode') throw new Error('bad extractor');
        return undefined;
      },
    });
    const a = gate.trackToolCall({ name: 'deploy_artifact', input: { remotePath: 'lib/x.js', body: 'deployed();' }, sessionId: 's', turnId: 1 });
    assert.equal(a.recorded, 1);
    assert.equal(a.changes[0].file, path.resolve(dir, 'lib/x.js'));
    assert.equal(a.changes[0].after, 'deployed();');
    assert.equal(a.changes[0].tool, 'deploy_artifact');
    const b = gate.trackToolCall({ name: 'write', input: { file_path: 'src/fallback.js', content: 'fallback();' }, sessionId: 's', turnId: 1 });
    assert.equal(b.recorded, 1, 'undefined falls back to the built-in extractor');
    const c = gate.trackToolCall({ name: 'suppress_me', input: { file_path: 'src/ignored.js', content: 'x' }, sessionId: 's', turnId: 1 });
    assert.equal(c.recorded, 0);
    const d = gate.trackToolCall({ name: 'explode', input: { x: 1 }, sessionId: 's', turnId: 1 });
    assert.equal(d.recorded, 0);
    assert.equal(errors.some((e) => e.context === 'extractChanges'), true);
    const out = gate.onTurnEnd({ sessionId: 's', turnId: 1 });
    assert.deepEqual(out.files.map((f) => path.basename(f)).sort(), ['fallback.js', 'x.js']);
  });
});

test('gate: promptLocale defaults to English, supports zh and a function; unknown locale falls back to en', () => {
  withTmp('gate-locale', (dir) => {
    const gEn = rc.createReviewGate({ cwd: dir });
    gEn.recordChange('src/a.js', { after: 'x', sessionId: 's', turnId: 1 });
    const en = gEn.onTurnEnd({ sessionId: 's', turnId: 1 });
    assert.ok(en.reminder.startsWith('[Review reminder]'));
    assert.ok(en.prompt.includes('You are an independent code reviewer.'));
    assert.ok(en.prompt.includes(FENCE + 'json'));

    const gZh = rc.createReviewGate({ cwd: dir, promptLocale: 'zh' });
    gZh.recordChange('src/a.js', { after: 'x', sessionId: 's', turnId: 1 });
    const zh = gZh.onTurnEnd({ sessionId: 's', turnId: 1 });
    assert.equal(zh.locale, 'zh');
    assert.ok(zh.reminder.includes('\u3010\u5ba1\u67e5\u5f85\u529e\u3011'));
    assert.ok(zh.prompt.includes('\u4f60\u662f\u72ec\u7acb\u4ee3\u7801\u5ba1\u67e5\u8005'));
    assert.ok(zh.prompt.includes('\u8f93\u51fa\u683c\u5f0f'));
    assert.ok(zh.reminder.includes('\u8981\u4e0d\u8981\u5ba1'));

    const seen = [];
    const gFn = rc.createReviewGate({ cwd: dir, promptLocale: (ctx) => { seen.push(ctx); return ctx.total >= 2 ? 'zh' : 'en'; } });
    gFn.recordChange('src/a.js', { after: 'x', sessionId: 's', turnId: 1 });
    assert.equal(gFn.onTurnEnd({ sessionId: 's', turnId: 1 }).locale, 'en');
    gFn.recordChange('src/a.js', { after: 'y', sessionId: 's', turnId: 2 });
    gFn.recordChange('src/b.js', { after: 'z', sessionId: 's', turnId: 2 });
    assert.equal(gFn.onTurnEnd({ sessionId: 's', turnId: 2 }).locale, 'zh');
    assert.equal(seen[1].total, 2);
    assert.equal(seen[1].sessionId, 's');

    const gBad = rc.createReviewGate({ cwd: dir, promptLocale: 'fr' });
    gBad.recordChange('src/a.js', { after: 'x', sessionId: 's', turnId: 1 });
    assert.equal(gBad.onTurnEnd({ sessionId: 's', turnId: 1 }).locale, 'en');
  });
});

test('gate: attentionHints are rendered from object or function; a throwing provider never breaks the reminder', () => {
  withTmp('gate-hints', (dir) => {
    const g1 = rc.createReviewGate({ cwd: dir, attentionHints: { errors: ['M1: truncated JSON'], experience: ['K1: bound the retry'] } });
    g1.recordChange('src/a.js', { after: 'x', sessionId: 's', turnId: 1 });
    const r1 = g1.onTurnEnd({ sessionId: 's', turnId: 1 });
    assert.ok(r1.prompt.includes('## Attention hints'));
    assert.ok(r1.prompt.includes('- errors: M1: truncated JSON'));
    assert.ok(r1.prompt.includes('- experience: K1: bound the retry'));
    assert.ok(r1.reminder.includes('Attention hints:'));
    assert.equal(r1.attentionHints.length, 2);

    const seen = [];
    const g2 = rc.createReviewGate({ cwd: dir, attentionHints: (ctx) => { seen.push(ctx); return ['Hint A']; } });
    g2.recordChange('src/a.js', { after: 'x', sessionId: 's', turnId: 1 });
    const r2 = g2.onTurnEnd({ sessionId: 's', turnId: 1 });
    assert.ok(r2.reminder.includes('- Hint A'));
    assert.equal(seen[0].total, 1);

    const errors = [];
    const g3 = rc.createReviewGate({ cwd: dir, attentionHints: () => { throw new Error('hints down'); }, onError: (e) => errors.push(e) });
    g3.recordChange('src/a.js', { after: 'x', sessionId: 's', turnId: 1 });
    const r3 = g3.onTurnEnd({ sessionId: 's', turnId: 1 });
    assert.equal(r3.reminded, true);
    assert.equal(r3.hintsError, 'hints down');
    assert.equal(r3.prompt.includes('## Attention hints'), false);
    assert.equal(errors.some((e) => e.context === 'attentionHints'), true);
  });
});

test('gate: custom verdictParser is used by gate.parseVerdict and failures become unparsed', () => {
  const gate = rc.createReviewGate({ verdictParser: (text) => (/APPROVE/.test(text) ? { verdict: 'pass', reason: 'approved', findings: [] } : 'fail') });
  assert.deepEqual(gate.parseVerdict('APPROVE'), { verdict: 'pass', reason: 'approved', findings: [] });
  assert.deepEqual(gate.parseVerdict('NOPE'), { verdict: 'fail', reason: '', findings: [] });
  const throwing = rc.createReviewGate({ verdictParser: () => { throw new Error('parser boom'); } });
  const out = throwing.parseVerdict('anything');
  assert.equal(out.verdict, 'unparsed');
  assert.ok(out.reason.includes('parser boom'));
  assert.deepEqual(out.findings, []);
});

// ---------------------------------------------------------------------------
// Directory expansion + recordChange directory entries
// ---------------------------------------------------------------------------

test('expandDirs: walks nested directories, honours maxDepth, limit, flat cap and keeps unreadable/empty entries', () => {
  withTmp('expand', (dir) => {
    fs.mkdirSync(path.join(dir, 'sub', 'deep', 'more'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.js'), 'a');
    fs.writeFileSync(path.join(dir, 'sub', 'b.js'), 'b');
    fs.writeFileSync(path.join(dir, 'sub', 'deep', 'c.js'), 'c');
    fs.writeFileSync(path.join(dir, 'sub', 'deep', 'more', 'd.js'), 'd');
    const all = rc.expandDirs([dir], 5, 100);
    assert.equal(all.skipped, 0);
    assert.deepEqual(all.files.map((f) => path.basename(f)).sort(), ['a.js', 'b.js', 'c.js', 'd.js']);
    const shallow = rc.expandDirs([dir], 2, 100);
    assert.equal(shallow.skipped, 1);
    assert.ok(shallow.files.some((f) => f.endsWith('deep')));
    assert.equal(shallow.files.some((f) => f.endsWith('c.js')), false);
    const capped = rc.expandDirs([dir], 5, 3);
    assert.ok(capped.skipped >= 1);
    assert.ok(capped.files.length <= 4, 'limit is enforced inside the walk loop (only the directory placeholder may exceed it)');
    const flat = rc.expandDirs([path.join(dir, 'a.js'), path.join(dir, 'sub', 'b.js'), path.join(dir, 'sub', 'deep', 'c.js'), path.join(dir, 'sub', 'deep', 'more', 'd.js')], 3, 2);
    assert.equal(flat.files.length, 2);
    assert.equal(flat.skipped, 2);
    const missing = rc.expandDirs([path.join(dir, 'nope.js')], 3, 10);
    assert.deepEqual(missing.files, [path.join(dir, 'nope.js')]);
    const empty = path.join(dir, 'empty');
    fs.mkdirSync(empty);
    const emptyOut = rc.expandDirs([empty], 3, 10);
    assert.deepEqual(emptyOut.files, [empty]);
  });
});

test('gate: recordChange on an ignored directory (node_modules) is ignored without walking it', () => {
  withTmp('gate-ignored-dir', (dir) => {
    fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'x');
    const gate = rc.createReviewGate({ cwd: dir });
    gate.recordChange(path.join(dir, 'node_modules'), { sessionId: 's', turnId: 1 });
    const out = gate.onTurnEnd({ sessionId: 's', turnId: 1 });
    assert.equal(out.reminded, false);
    assert.equal(out.reason, 'no_code_changes');
    assert.equal(out.ignored, 1);
    assert.equal(out.unexpanded, 0);
  });
});

test('gate: recordChange(directory) expands files with maxDepth/limit and reports unexpanded entries', () => {
  withTmp('gate-dir', (dir) => {
    const pkg = path.join(dir, 'pkg');
    fs.mkdirSync(path.join(pkg, 'sub', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'x.js'), 'x');
    fs.writeFileSync(path.join(pkg, 'y.js'), 'y');
    fs.writeFileSync(path.join(pkg, 'sub', 'z.js'), 'z');
    fs.writeFileSync(path.join(pkg, 'sub', 'deep', 'w.js'), 'w');
    const gate = rc.createReviewGate({ cwd: dir, maxDepth: 2, maxFiles: 20 });
    gate.recordChange(pkg, { sessionId: 's', turnId: 1 });
    const out = gate.onTurnEnd({ sessionId: 's', turnId: 1 });
    assert.equal(out.unexpanded, 1);
    assert.ok(out.files.some((f) => f.endsWith('x.js')));
    assert.ok(out.files.some((f) => f.endsWith('z.js')));
    assert.ok(out.files.some((f) => f.endsWith('deep')), 'unexpanded sub-directory is surfaced as an entry');
    assert.equal(out.files.some((f) => f.endsWith('w.js')), false);
    assert.ok(out.reminder.includes('were not expanded'));
  });
});

// ---------------------------------------------------------------------------
// Prompt / rendering
// ---------------------------------------------------------------------------

test('renderChange caps huge content and marks truncation; reviewPrompt declares omitted items', () => {
  const big = 'a'.repeat(20000);
  const rendered = rc.renderChange({ file: 'x.js', tool: 'edit', editIndex: 3, before: big, after: big });
  assert.ok(rendered.includes('(edit #3)'));
  assert.ok(rendered.includes('Before:'));
  assert.ok(rendered.includes('\u2026[truncated]'));
  assert.ok(rendered.length < 20000);
  const prompt = rc.reviewPrompt([{ file: 'x.js', before: big, after: null }], '/workspace', 5, { locale: 'en' });
  assert.ok(prompt.includes('5 in total; only the first 1 are listed'));
  assert.ok(prompt.includes('4 more item(s) were not listed'));
  assert.ok(prompt.includes('{\"verdict\":\"pass|fail|no_code\"'));
  const zh = rc.reviewPrompt([{ file: 'x.js', shellCommand: 'rm -rf x.js' }], '/workspace', 1, { locale: 'zh' });
  assert.ok(zh.includes('\u672c\u8f6e\u6267\u884c\u7684\u547d\u4ee4'));
  const plain = rc.renderChange({ file: 'x.js' });
  assert.ok(plain.includes('(Content not provided'));
});

// ---------------------------------------------------------------------------
// Verdict parsing / merging
// ---------------------------------------------------------------------------

test('parseVerdict: strict JSON, fenced blocks, surrounding prose and normalisation', () => {
  const strict = rc.parseVerdict('{"verdict":"FAIL","reason":"broken","findings":[{"severity":"high","file":"a.js","problem":"p","fix":"f"}, 3, null]}');
  assert.equal(strict.verdict, 'fail');
  assert.equal(strict.reason, 'broken');
  assert.equal(strict.findings.length, 1);
  const fenced = rc.parseVerdict('Explanation:\n' + FENCE + 'js\nconst x = {a:1}\n' + FENCE + '\n\n' + FENCE + 'json\n{"verdict":"pass","reason":"looks fine","findings":[]}\n' + FENCE + '\n');
  assert.equal(fenced.verdict, 'pass');
  assert.equal(fenced.reason, 'looks fine');
  const prose = rc.parseVerdict('Here is the result: {"verdict":"no_code","reason":"docs only","findings":[]} Thanks');
  assert.equal(prose.verdict, 'no_code');
  assert.equal(rc.parseVerdict('{"verdict":"pass","reason":123,"findings":"no"}').reason, '');
  assert.deepEqual(rc.parseVerdict('{"verdict":"pass","reason":"ok","findings":"no"}').findings, []);
  assert.equal(rc.parseVerdict('{"verdict":"weird"}').verdict, 'unparsed');
});

test('parseVerdict: lenient extraction, natural language and unparsed fallback never throw', () => {
  const lenient = rc.parseVerdict('{"verdict":"no_code","reason":"changed delivery:"caller" only","findings":[]}');
  assert.equal(lenient.verdict, 'no_code');
  assert.ok(lenient.reason.includes('caller'));
  assert.equal(rc.parseVerdict('{"verdict":"pass","reason":"he said "ok"').verdict, 'pass');
  assert.equal(rc.parseVerdict('\u7ed3\u8bba\u4e0d\u53d8\uff1apass').verdict, 'pass');
  assert.equal(rc.parseVerdict('verdict: FAIL').verdict, 'fail');
  const bad = rc.parseVerdict('I am not sure about this one');
  assert.equal(bad.verdict, 'unparsed');
  assert.ok(bad.reason.includes('not sure'));
  assert.deepEqual(rc.parseVerdict('').verdict, 'unparsed');
  assert.equal(rc.parseVerdict(null).verdict, 'unparsed');
});

test('mergeVerdicts / merge: precedence, dedupe, reason concatenation, empty input', () => {
  assert.equal(rc.merge, rc.mergeVerdicts);
  assert.equal(rc.mergeVerdicts([]).verdict, 'unparsed');
  const f = { severity: 'high', file: 'a.js', problem: 'p', fix: 'x' };
  const m1 = rc.mergeVerdicts([
    { verdict: 'pass', reason: 'ok', findings: [] },
    { verdict: 'fail', reason: 'bug', findings: [f] },
    { verdict: 'fail', reason: 'bug2', findings: [f] },
  ]);
  assert.equal(m1.verdict, 'fail');
  assert.equal(m1.findings.length, 1);
  assert.equal(m1.reason, 'ok | bug | bug2');
  assert.equal(rc.mergeVerdicts([{ verdict: 'pass' }, { verdict: 'no_code' }]).verdict, 'pass');
  assert.equal(rc.mergeVerdicts([{ verdict: 'pass' }, { verdict: 'unparsed' }]).verdict, 'unparsed');
  assert.equal(rc.mergeVerdicts([{ verdict: 'no_code' }, { verdict: 'no_code' }]).verdict, 'no_code');
  assert.equal(rc.mergeVerdicts('pass').verdict, 'pass');
  assert.equal(rc.mergeVerdicts([null, { verdict: 'fail' }]).verdict, 'fail');
});

// ---------------------------------------------------------------------------
// Git + CLI
// ---------------------------------------------------------------------------

test('git helpers: status parsing, repoRootOf, contentFingerprint baseline; non-git dirs return null', () => {
  const repo = makeRepo();
  const other = tmpDir('nongit');
  try {
    fs.writeFileSync(path.join(repo, 'base.js'), 'const base = 2;\n');
    fs.writeFileSync(path.join(repo, 'new.js'), 'export const n = 1;\n');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const a: number = 1;\n');
    fs.writeFileSync(path.join(repo, 'notes.md'), '# hi');
    const dirty = rc.gitChangedFiles(repo);
    assert.ok(Array.isArray(dirty));
    const canon = (p) => { try { return fs.realpathSync.native(p).toLowerCase(); } catch { return path.resolve(p).toLowerCase(); } };
    const norm = canon;
    const set = new Set(dirty.map(norm));
    assert.ok(set.has(norm(path.join(repo, 'base.js'))));
    assert.ok(set.has(norm(path.join(repo, 'new.js'))));
    // --untracked-files=normal collapses a brand-new directory into one entry; expandDirs opens it.
    assert.ok(dirty.some((p) => path.basename(p) === 'src' && fs.statSync(p).isDirectory()));
    const expanded = rc.expandDirs(dirty, 4, 100);
    assert.ok(expanded.files.some((f) => norm(f) === norm(path.join(repo, 'src', 'app.ts'))));
    assert.equal(canon(rc.repoRootOf(path.join(repo, 'src'))), canon(repo));
    assert.equal(rc.repoRootOf(other), null);
    assert.equal(rc.gitChangedFiles(other), null);
    assert.notEqual(rc.contentFingerprint(path.join(repo, 'base.js')), 'missing');
    assert.equal(rc.contentFingerprint(path.join(repo, 'nope.js')), 'missing');
    const baseline = new Map();
    const first = rc.gitChangedFiles(repo, { baseline, baselineKey: 's1' });
    assert.ok(first.length >= 3, 'first call reports every dirty file');
    assert.deepEqual(rc.gitChangedFiles(repo, { baseline, baselineKey: 's1' }), [], 'unchanged files are not reported again');
    fs.writeFileSync(path.join(repo, 'base.js'), 'const base = 3;\n');
    const after = rc.gitChangedFiles(repo, { baseline, baselineKey: 's1' });
    assert.deepEqual(after.map((p) => path.basename(p)), ['base.js']);
  } finally { rm(repo); rm(other); }
});

test('gitChangedFiles({since}) lists tracked diff files since a ref, not untracked ones', () => {
  const repo = makeRepo();
  try {
    fs.writeFileSync(path.join(repo, 'base.js'), 'const base = 2;\n');
    assert.equal(git(repo, ['add', 'base.js']).status, 0);
    assert.equal(git(repo, ['commit', '-q', '-m', 'second']).status, 0);
    fs.writeFileSync(path.join(repo, 'base.js'), 'const base = 3;\n');
    fs.writeFileSync(path.join(repo, 'untracked.js'), 'x\n');
    const files = rc.gitChangedFiles(repo, { since: 'HEAD' });
    assert.deepEqual(files.map((p) => path.basename(p)), ['base.js']);
  } finally { rm(repo); }
});

test('CLI: --help / help exit 0 with usage; unknown option/command and non-git scan exit 2', () => {
  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes('Usage:'));
  assert.ok(help.stdout.includes('scan'));
  assert.equal(runCli(['help']).status, 0);
  const badOpt = runCli(['scan', '--bogus']);
  assert.equal(badOpt.status, 2);
  assert.ok(badOpt.stderr.includes('unknown option'));
  const badCmd = runCli(['wat']);
  assert.equal(badCmd.status, 2);
  assert.ok(badCmd.stderr.includes('unknown command'));
  const dir = tmpDir('cl-nongit');
  try {
    const r = runCli(['scan', '--cwd', dir]);
    assert.equal(r.status, 2);
    assert.ok(r.stderr.includes('git could not list changes'));
  } finally { rm(dir); }
});

test('CLI: scan filters non-reviewable paths, --json --reminder emits valid JSON, and nothing is written', () => {
  const repo = makeRepo();
  try {
    fs.writeFileSync(path.join(repo, 'base.js'), 'const base = 2;\n');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const a: number = 1;\n');
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs', 'guide.md'), '# guide');
    fs.mkdirSync(path.join(repo, 'node_modules', 'x'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules', 'x', 'index.js'), 'module.exports = 1;');
    fs.mkdirSync(path.join(repo, '.debug'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.debug', 'cache.cjs'), 'x');
    fs.mkdirSync(path.join(repo, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'dist', 'bundle.js'), 'x');
    fs.writeFileSync(path.join(repo, 'README.md'), '# readme');
    const beforeFiles = listWorkspaceFiles(repo);
    const beforeBase = fs.readFileSync(path.join(repo, 'base.js'), 'utf8');

    const plain = runCli(['scan', '--cwd', repo]);
    assert.equal(plain.status, 0, plain.stderr);
    const lines = plain.stdout.trim().split(/\r?\n/).filter(Boolean);
    const bases = lines.map((l) => path.basename(l)).sort();
    assert.ok(bases.includes('base.js'));
    assert.ok(bases.includes('app.ts'));
    assert.ok(bases.includes('README.md'));
    assert.equal(bases.includes('guide.md'), false);
    assert.equal(bases.includes('index.js'), false);
    assert.equal(bases.includes('cache.cjs'), false);
    assert.equal(bases.includes('bundle.js'), false);
    assert.ok(lines.every((l) => path.isAbsolute(l)));

    const j = runCli(['scan', '--cwd', repo, '--json', '--reminder']);
    assert.equal(j.status, 0, j.stderr);
    const obj = JSON.parse(j.stdout);
    assert.equal(obj.ok, true);
    assert.equal(obj.total, obj.reviewable.length);
    assert.deepEqual(obj.reviewable.slice().sort(), lines.slice().sort());
    assert.equal(typeof obj.reminder, 'string');
    assert.ok(obj.reminder.startsWith('[Review reminder]'));
    assert.equal(typeof obj.reviewPrompt, 'string');
    assert.ok(obj.reviewPrompt.includes('You are an independent code reviewer.'));
    assert.equal(obj.locale, 'en');

    const zh = runCli(['scan', '--cwd', repo, '--json', '--reminder', '--locale', 'zh']);
    assert.equal(JSON.parse(zh.stdout).reminder.includes('\u3010\u5ba1\u67e5\u5f85\u529e\u3011'), true);

    const capped = runCli(['scan', '--cwd', repo, '--json', '--max-files', '1']);
    const capObj = JSON.parse(capped.stdout);
    assert.equal(capObj.listed, 1);
    assert.ok(capObj.overflow >= 1);
    assert.equal(capObj.overflowFiles.length, capObj.overflow);

    const textRem = runCli(['scan', '--cwd', repo, '--reminder']);
    assert.equal(textRem.status, 0);
    assert.ok(textRem.stdout.includes('[Review reminder]'));

    assert.deepEqual(listWorkspaceFiles(repo), beforeFiles, 'CLI must not create or delete workspace files');
    assert.equal(fs.readFileSync(path.join(repo, 'base.js'), 'utf8'), beforeBase);
  } finally { rm(repo); }
});

test('CLI: scan on a clean repository prints nothing; --since lists committed diff files; bad ref exits 2', () => {
  const repo = makeRepo();
  try {
    const clean = runCli(['scan', '--cwd', repo]);
    assert.equal(clean.status, 0, clean.stderr);
    assert.equal(clean.stdout.trim(), '');
    fs.writeFileSync(path.join(repo, 'base.js'), 'const base = 2;\n');
    assert.equal(git(repo, ['add', 'base.js']).status, 0);
    assert.equal(git(repo, ['commit', '-q', '-m', 'second']).status, 0);
    fs.writeFileSync(path.join(repo, 'base.js'), 'const base = 3;\n');
    fs.writeFileSync(path.join(repo, 'newfeature.ts'), 'export const x = 1;\n');
    const since = runCli(['scan', '--cwd', repo, '--since', 'HEAD', '--json']);
    assert.equal(since.status, 0, since.stderr);
    const obj = JSON.parse(since.stdout);
    assert.deepEqual(obj.reviewable.map((p) => path.basename(p)), ['base.js']);
    const bad = runCli(['scan', '--cwd', repo, '--since', 'no-such-ref-xyz']);
    assert.equal(bad.status, 2);
    assert.ok(bad.stderr.includes('git could not list changes'));
  } finally { rm(repo); }
});

test('package metadata: zero runtime dependencies, bin and test script declared', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'cicada-review-core');
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.bin['cicada-review'], './bin/cicada-review.cjs');
  assert.equal(pkg.main, 'index.cjs');
  assert.ok(pkg.scripts.test.includes('node --test'));
  assert.equal(typeof rc.VERSION, 'string');
  assert.equal(typeof rc.createReviewGate, 'function');
  assert.equal(typeof rc.gitChangedFiles, 'function');
  assert.equal(typeof rc.parseVerdict, 'function');
  assert.equal(typeof rc.merge, 'function');
});
