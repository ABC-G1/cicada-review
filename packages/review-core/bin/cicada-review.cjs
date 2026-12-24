#!/usr/bin/env node
'use strict';
/**
 * cicada-review CLI — read-only scan helper.
 * Never writes files, never runs a reviewer, never executes user commands.
 */
const path = require('node:path');
const rc = require('../index.cjs');
const BT = String.fromCharCode(96);

function usage() {
  return [
    'cicada-review ' + rc.VERSION + ' — read-only review scan helper',
    '',
    'Usage:',
    '  cicada-review scan [options]',
    '  cicada-review help | --help',
    '',
    'Commands:',
    '  scan      List code-related files changed in the git working tree (or since a ref).',
    '  help      Show this help.',
    '',
    'Options:',
    '  --cwd <dir>        Repository/directory to scan (default: current directory)',
    '  --since <ref>      Use ' + BT + 'git diff <ref>' + BT + ' instead of working-tree status',
    '  --json             Print one JSON object instead of plain paths',
    '  --reminder         Also emit a review reminder (and the review prompt with --json)',
    '  --max-files <n>    Maximum files listed (default: 30)',
    '  --max-depth <n>    Directory expansion depth limit (default: 4)',
    '  --locale <en|zh>   Reminder/prompt language (default: en)',
    '  -h, --help         Show this help',
    '',
    'Exit codes: 0 = ok, 2 = usage error or git unavailable.',
    'Security: this command only reads git metadata and never modifies repository files.',
  ].join('\n');
}

function fail(message) {
  process.stderr.write('cicada-review: ' + message + '\n');
  process.exit(2);
}

function parseArgs(argv) {
  const out = { command: null, help: false, cwd: process.cwd(), since: null, json: false, reminder: false, maxFiles: 30, maxDepth: 4, locale: 'en' };
  const take = (i, name) => {
    if (i + 1 >= argv.length) fail('missing value for ' + name);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    if (a === '--json') { out.json = true; continue; }
    if (a === '--reminder') { out.reminder = true; continue; }
    let key = a, val;
    const eq = a.indexOf('=');
    if (a.startsWith('--') && eq > 0) { key = a.slice(0, eq); val = a.slice(eq + 1); }
    if (key === '--cwd') { out.cwd = val !== undefined ? val : take(i++, key); }
    else if (key === '--since') { out.since = val !== undefined ? val : take(i++, key); }
    else if (key === '--max-files') { const v = Number(val !== undefined ? val : take(i++, key)); if (!Number.isInteger(v) || v <= 0) fail('--max-files must be a positive integer'); out.maxFiles = v; }
    else if (key === '--max-depth') { const v = Number(val !== undefined ? val : take(i++, key)); if (!Number.isInteger(v) || v <= 0) fail('--max-depth must be a positive integer'); out.maxDepth = v; }
    else if (key === '--locale') { const v = val !== undefined ? val : take(i++, key); if (v !== 'en' && v !== 'zh') fail('--locale must be en or zh'); out.locale = v; }
    else if (a.startsWith('-')) { fail('unknown option: ' + a); }
    else if (out.command === null) { out.command = a; }
    else fail('unexpected argument: ' + a);
  }
  return out;
}

function main(argv) {
  const args = parseArgs(argv);
  if (args.help || args.command === 'help' || args.command === null) {
    process.stdout.write(usage() + '\n');
    process.exit(0);
  }
  if (args.command !== 'scan') fail('unknown command: ' + args.command);
  const cwd = path.resolve(args.cwd);
  const raw = rc.gitChangedFiles(cwd, args.since ? { since: args.since } : {});
  if (raw === null) fail('git could not list changes in ' + cwd + (args.since ? ' since ' + args.since : ''));

  // Filter ignored dirs before expanding so node_modules/.git etc. are never walked.
  const rawReviewable = raw.filter((f) => rc.isReviewable(f));
  const expanded = rc.expandDirs(rawReviewable, args.maxDepth, args.maxFiles * 4);
  const seen = new Set();
  const reviewable = [];
  for (const f of expanded.files) {
    if (seen.has(f)) continue;
    seen.add(f);
    if (!rc.isReviewable(f)) continue;
    reviewable.push(f);
  }
  const listed = reviewable.slice(0, args.maxFiles);
  const overflow = reviewable.length - listed.length;
  const summary = listed.map((f) => ({ file: f, tool: 'git', editIndex: 0 }));
  const reminder = args.reminder
    ? rc.createReminder({ changes: summary, total: reviewable.length, unexpanded: expanded.skipped, locale: args.locale })
    : undefined;
  const prompt = args.reminder
    ? rc.reviewPrompt(summary, cwd, reviewable.length, { locale: args.locale })
    : undefined;

  if (args.json) {
    const obj = {
      ok: true, cwd, since: args.since || null, total: reviewable.length,
      listed: listed.length, overflow, unexpanded: expanded.skipped,
      reviewable: listed,
    };
    if (overflow > 0) obj.overflowFiles = reviewable.slice(args.maxFiles);
    if (args.reminder) { obj.reminder = reminder; obj.reviewPrompt = prompt; obj.locale = args.locale; }
    process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
    process.exit(0);
  }
  const lines = listed.slice();
  let text = lines.join('\n');
  if (args.reminder) text += (text ? '\n\n' : '') + reminder;
  if (text) process.stdout.write(text + '\n');
  process.exit(0);
}

try {
  main(process.argv.slice(2));
} catch (err) {
  fail(err && err.message ? err.message : String(err));
}
