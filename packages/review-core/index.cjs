'use strict';
/**
 * cicada-review-core
 * Host-agnostic, zero-dependency auto-review reminder framework.
 *
 * The gate only RECORDS code-related changes and, at turn end, produces a structured
 * reminder + review prompt. It never dispatches a reviewer, never steers/blocks a turn
 * by itself, never writes files and never executes user-provided commands.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const VERSION = '0.1.0';
const BT = String.fromCharCode(96);
const FENCE = BT + BT + BT;

const DEFAULTS = Object.freeze({
  maxFiles: 30,
  maxDepth: 4,
  maxReviewsPerTurn: 2,
  promptLocale: 'en',
  beforeMaxChars: 4000,
  afterMaxChars: 8000,
  commandMaxChars: 4000,
});

// ---------------------------------------------------------------------------
// Change classification
// ---------------------------------------------------------------------------

/** File names that are always sent to review even when their extension is excluded. */
const REVIEWABLE_ALWAYS = new Set([
  'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'yarn.lock',
  'tsconfig.json', 'jsconfig.json', 'settings.yaml',
  'agents.md', 'readme.md',
  'cargo.lock', 'cargo.toml', 'poetry.lock', 'pyproject.toml', 'pipfile.lock', 'pipfile',
  'uv.lock', 'go.sum', 'go.mod', 'gemfile.lock', 'gemfile', 'composer.json', 'composer.lock',
  'requirements.txt', 'environment.yml',
]);

/** Config-ish .json/.toml/.yaml/.yml names whose file name is open-ended. */
const CONFIG_NAME_HINT = /(config|settings|tsconfig|jsconfig|eslint|prettier|babel|manifest|openapi)/;

/** Generated / dependency / cache directories that are never review targets. */
const IGNORED_PATH_SEGMENTS = new Set([
  '.git', 'node_modules', '.debug', 'build-cache', '.cache', '__pycache__', 'coverage',
  '.nyc_output', '.pytest_cache', '.mypy_cache', '.turbo', '.parcel-cache',
  '.venv', 'venv', '.next', '.nuxt', 'dist', 'vendor',
]);

/** Extensions that are data / docs / binaries rather than executable semantics. */
const UNREVIEWABLE_EXTENSIONS = new Set([
  '.md', '.markdown', '.mdx', '.txt', '.rst', '.adoc', '.org', '.tex',
  '.json', '.jsonl', '.ndjson', '.zstd', '.gz', '.zip', '.tar', '.7z',
  '.csv', '.tsv', '.parquet', '.pkl', '.pickle', '.npy', '.npz',
  '.log', '.bak', '.tmp', '.swp', '.lock',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.svg',
  '.pdf', '.mp3', '.mp4', '.wav', '.webm', '.woff', '.woff2', '.ttf',
  '.pt', '.pth', '.bin', '.onnx', '.safetensors', '.ckpt', '.h5',
  '.exe', '.dll', '.so', '.dylib', '.node', '.wasm',
]);

function toSlashPath(file) {
  return ('/' + String(file).replace(/\\/g, '/')).replace(/\/{2,}/g, '/');
}

function isIgnoredPath(file, extraSegments) {
  const slash = toSlashPath(file).toLowerCase();
  const segs = slash.split('/').filter(Boolean);
  for (const seg of segs) {
    if (IGNORED_PATH_SEGMENTS.has(seg)) return true;
    if (seg.startsWith('.review-')) return true;
    if (extraSegments && extraSegments.has(seg)) return true;
  }
  return false;
}

/**
 * Decide whether a path is worth sending to review.
 * Fail-safe: on any internal error returns true (review costs time; silently skipping is worse).
 * @param {string} file
 * @returns {boolean}
 */
function isReviewable(file) {
  try {
    if (typeof file !== 'string' || file === '') return true;
    if (isIgnoredPath(file)) return false;
    const parts = String(file).split(/[\\/]/);
    const name = (parts[parts.length - 1] || '').toLowerCase();
    if (!name) return true;
    if (REVIEWABLE_ALWAYS.has(name)) return true;
    if (/^tsconfig(\..+)?\.json$/.test(name)) return true;
    const dot = name.lastIndexOf('.');
    if (dot <= 0) return true; // extensionless: Makefile, Dockerfile, directories
    const ext = name.slice(dot);
    if ((ext === '.json' || ext === '.toml' || ext === '.yaml' || ext === '.yml') && CONFIG_NAME_HINT.test(name)) return true;
    return !UNREVIEWABLE_EXTENSIONS.has(ext);
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Shell command write heuristics (never executed; text-only classification)
// ---------------------------------------------------------------------------

const SHELL_WRITE_ANCHORED = [
  /(^|[|;&])\s*(tee|dd|truncate)\s+[^\s|;&]+/im,
  /(^|[|;&])\s*patch\s+(-p\d+|--?[A-Za-z-]+|<|\.{1,2}[\\/])/im,
  /(^|[|;&])\s*(rm|mv|cp|mkdir|rmdir|touch|chmod|chown)\s+[^\s|;&]/im,
  /(^|[|;&])\s*(del|erase|rd|ren|rename|copy|move|md|ni|ri|si)\s+[^\s|;&]/im,
];
const SHELL_WRITE_PATTERNS = [
  /\bgit\s+(checkout|restore|reset|stash\s+(pop|apply)|apply|am|merge|pull|rebase|revert|cherry-pick|switch|clean|rm|mv|submodule\s+update)\b/i,
  /\bsed\s+-i\b/i,
  /\b(Set-Content|Add-Content|Out-File|Clear-Content|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item|Set-ItemProperty)\b/i,
  /\b(writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|writeSync|unlinkSync|unlink|renameSync|mkdirSync|rmSync|rmdirSync)\s*\(/i,
  /\b(os\.remove|os\.unlink|os\.rmdir|shutil\.rmtree|shutil\.move|shutil\.copy)\s*\(/i,
  /\b(npm|pnpm|yarn|bun)\s+(install|add|remove|uninstall|ci|upgrade|update)\b/i,
];
const SHELL_OPEN_WRITE = /\bopen\s*\(\s*[^)\n]{0,200}?['"](w|wb|a|ab|x|xb)['"]/i;
const SHELL_NESTED_HEAD = /(?:^|[\s;&|])(?:bash|sh|zsh|pwsh|powershell|cmd|node|deno|bun|python|python3)(?:\s+-{1,2}[A-Za-z][A-Za-z-]*)*\s+(?:-c|-Command|\/c|-e|--eval|-exec)\s+/gi;
const SHELL_EVAL_HEAD = /\beval\s+/gi;

function stripLiterals(text) {
  return String(text || '')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
}

function nestedPayloads(text) {
  const payloads = [];
  const collect = (headRe) => {
    headRe.lastIndex = 0;
    let head;
    while ((head = headRe.exec(text)) !== null) {
      const open = head.index + head[0].length;
      const quote = text[open];
      if (quote !== '"' && quote !== "'") continue;
      let i = open + 1;
      while (i < text.length) {
        const ch = text[i];
        if (ch === '\\') { i += 2; continue; }
        if (ch === quote) break;
        i += 1;
      }
      if (i >= text.length) continue;
      payloads.push(text.slice(open + 1, i).replace(/\\(["'\\])/g, '$1'));
      headRe.lastIndex = i + 1;
    }
  };
  collect(SHELL_NESTED_HEAD);
  collect(SHELL_EVAL_HEAD);
  return payloads;
}

/**
 * Heuristically decide whether a shell/code snippet appears to write files.
 * Conservative: true = "might write". Never executes anything.
 * @param {string} text
 * @param {number} [depth]
 * @returns {boolean}
 */
function looksLikeShellWrite(text, depth) {
  try {
    const d = typeof depth === 'number' ? depth : 0;
    const raw = String(text || '');
    if (!raw) return false;
    if (SHELL_OPEN_WRITE.test(raw)) return true;
    if (SHELL_WRITE_ANCHORED.some((re) => re.test(raw))) return true;
    const stripped = stripLiterals(raw);
    if (SHELL_WRITE_PATTERNS.some((re) => re.test(stripped))) return true;
    if (d >= 3) return false;
    for (const payload of nestedPayloads(raw)) {
      if (looksLikeShellWrite(payload, d + 1)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Tool-call change extraction
// ---------------------------------------------------------------------------

const WRITE_TOOLS = new Set(['write', 'write_file', 'create_file', 'write_text_file', 'write_file_content']);
const EDIT_TOOLS = new Set(['edit', 'edit_file', 'str_replace', 'str_replace_editor', 'replace_in_file', 'patch_file']);
const MULTI_EDIT_TOOLS = new Set(['multi_edit', 'multiedit', 'multi_replace']);
const DELETE_TOOLS = new Set(['delete_file', 'remove_file']);
const MUTATING_TOOLS = new Set([...WRITE_TOOLS, ...EDIT_TOOLS, ...MULTI_EDIT_TOOLS, 'apply_patch', ...DELETE_TOOLS]);
const SHELL_TOOLS = new Set(['pwsh', 'powershell', 'shell', 'bash', 'sh', 'zsh', 'run_code', 'code', 'exec', 'command', 'terminal', 'run_shell']);

const FILE_KEYS = ['file_path', 'path', 'file', 'filename', 'target_file', 'target'];
const BEFORE_KEYS = ['old_string', 'old_str', 'oldText', 'old_text', 'before', 'original', 'old'];
const AFTER_KEYS = ['new_string', 'new_str', 'newText', 'new_text', 'content', 'text', 'after', 'replacement', 'new'];
const PATCH_KEYS = ['patch', 'diff', 'input', 'patchText', 'content'];
const COMMAND_KEYS = ['command', 'code', 'script', 'text', 'cmd', 'commandLine'];

function firstString(obj, keys) {
  if (!obj || typeof obj !== 'object') return null;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string') return v;
  }
  return null;
}

/**
 * Extract {file, before, after, tool} from a reference-style exec object ({name, arguments}).
 * Returns null when no file path can be found.
 */
function changeOf(exec) {
  const args = exec && exec.arguments;
  if (!args || typeof args !== 'object') return null;
  const file = args.file_path || args.path || args.file || args.filename;
  if (typeof file !== 'string' || file === '') return null;
  const before = args.old_string || args.old_str || args.oldText || args.before;
  const after = args.new_string || args.new_str || args.newText || args.content || args.text || args.after;
  return {
    file,
    before: typeof before === 'string' ? before : null,
    after: typeof after === 'string' ? after : null,
    tool: (exec && exec.name) || 'unknown',
  };
}

function parseApplyPatchText(text) {
  const lines = String(text || '').split(/\r?\n/);
  const entries = [];
  let cur = null;
  const finish = () => { if (cur) { entries.push(cur); cur = null; } };
  for (const line of lines) {
    let m;
    if ((m = /^\*\*\* Add File:\s*(.+?)\s*$/.exec(line))) { finish(); cur = { kind: 'add', file: m[1], body: [] }; continue; }
    if ((m = /^\*\*\* Update File:\s*(.+?)\s*$/.exec(line))) { finish(); cur = { kind: 'update', file: m[1], body: [] }; continue; }
    if ((m = /^\*\*\* Delete File:\s*(.+?)\s*$/.exec(line))) { finish(); cur = { kind: 'delete', file: m[1], body: [] }; continue; }
    if ((m = /^\*\*\* Move to:\s*(.+?)\s*$/.exec(line))) { if (cur) cur.moveTo = m[1]; continue; }
    if (/^\*\*\* End Patch/.test(line)) { finish(); continue; }
    if (/^\*\*\* (Begin Patch|End of File)/.test(line)) continue;
    if (cur) cur.body.push(line);
  }
  finish();
  return entries;
}

function resolveChangePath(cwd, file) {
  if (file === '(shell)') return file;
  return path.isAbsolute(file) ? path.normalize(file) : path.resolve(cwd, file);
}

/**
 * Default extractor for common write/edit/apply_patch/shell tool calls.
 * Returns an array of change objects. Never throws on malformed input.
 *
 * @param {{name?: string, input?: any, output?: any, isError?: boolean}} toolCall
 * @param {{cwd?: string}} [options]
 * @returns {Array<object>}
 */
function extractChangesFromToolCall(toolCall, options = {}) {
  try {
    if (!toolCall || typeof toolCall !== 'object') return [];
    const name = typeof toolCall.name === 'string' ? toolCall.name : '';
    if (!name) return [];
    if (toolCall.isError === true) return [];
    if (toolCall.output && typeof toolCall.output === 'object' && toolCall.output.isError === true) return [];
    const cwd = options.cwd || process.cwd();
    const lower = name.toLowerCase();
    let input = toolCall.input;
    if (typeof input === 'string') {
      if (SHELL_TOOLS.has(lower)) input = { command: input };
      else if (lower === 'apply_patch') input = { patch: input };
      else input = {};
    }
    if (!input || typeof input !== 'object') return [];
    const changes = [];
    const push = (file, before, after, extra) => {
      if (typeof file !== 'string' || !file.trim()) return;
      const c = { file: resolveChangePath(cwd, file.trim()), tool: name, before: typeof before === 'string' ? before : null, after: typeof after === 'string' ? after : null };
      if (extra && typeof extra === 'object') Object.assign(c, extra);
      changes.push(c);
    };

    if (SHELL_TOOLS.has(lower)) {
      const cmd = firstString(input, COMMAND_KEYS);
      if (cmd && looksLikeShellWrite(cmd)) {
        changes.push({ file: '(shell)', tool: name, before: null, after: null, shellCommand: cmd });
      }
      return changes;
    }

    if (lower === 'apply_patch') {
      const text = firstString(input, PATCH_KEYS) || '';
      for (const entry of parseApplyPatchText(text)) {
        let after = null;
        if (entry.kind === 'add') after = entry.body.map((l) => (l.startsWith('+') ? l.slice(1) : l)).join('\n');
        else if (entry.kind === 'update') after = entry.body.join('\n');
        const target = entry.moveTo || entry.file;
        push(target, null, entry.kind === 'delete' ? null : after, entry.kind === 'delete' ? { deleted: true } : undefined);
      }
      return changes;
    }

    const file = firstString(input, FILE_KEYS);
    if (DELETE_TOOLS.has(lower)) { push(file, null, null, { deleted: true }); return changes; }

    if (MULTI_EDIT_TOOLS.has(lower)) {
      const edits = Array.isArray(input.edits) ? input.edits : (Array.isArray(input.changes) ? input.changes : (Array.isArray(input.operations) ? input.operations : null));
      if (edits) {
        for (const e of edits) {
          if (!e || typeof e !== 'object') continue;
          push(file, firstString(e, BEFORE_KEYS), firstString(e, AFTER_KEYS));
        }
        return changes;
      }
      push(file, firstString(input, BEFORE_KEYS), firstString(input, AFTER_KEYS));
      return changes;
    }

    if (WRITE_TOOLS.has(lower)) {
      const after = firstString(input, ['content', 'text', 'contents', 'data', 'new_string', 'new_str', 'after']);
      push(file, null, after);
      return changes;
    }
    if (EDIT_TOOLS.has(lower)) {
      push(file, firstString(input, BEFORE_KEYS), firstString(input, AFTER_KEYS));
      return changes;
    }
    return [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Directory expansion
// ---------------------------------------------------------------------------

/**
 * Expand directory entries into files, bounded by maxDepth and limit.
 * Returns { files: string[], skipped: number }. Never throws.
 */
function expandDirs(entries, maxDepth, limit) {
  const out = [];
  let skipped = 0;
  const lim = Number.isInteger(limit) && limit > 0 ? limit : 0;
  const depthLimit = Number.isInteger(maxDepth) && maxDepth > 0 ? maxDepth : 1;
  const walk = (dir, depth) => {
    let children = [];
    try { children = fs.readdirSync(dir, { withFileTypes: true }); } catch { out.push(dir); return; }
    children.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    for (const child of children) {
      if (lim > 0 && out.length >= lim) { out.push(dir); skipped += 1; return; }
      const childPath = path.join(dir, child.name);
      if (child.isFile()) out.push(childPath);
      else if (child.isDirectory()) {
        if (depth + 1 >= depthLimit) { out.push(childPath); skipped += 1; }
        else walk(childPath, depth + 1);
      }
    }
  };
  for (const entry of Array.isArray(entries) ? entries : []) {
    let isDir = false;
    try { isDir = fs.statSync(entry).isDirectory(); } catch { isDir = false; }
    if (!isDir) {
      if (lim > 0 && out.length >= lim) { skipped += 1; continue; }
      out.push(entry);
      continue;
    }
    const before = out.length;
    walk(entry, 0);
    if (out.length === before) out.push(entry);
  }
  return { files: out, skipped };
}

// ---------------------------------------------------------------------------
// Rendering (localized, prompt-safe)
// ---------------------------------------------------------------------------

function clip(text, max) {
  const s = String(text);
  if (s.length <= max) return s;
  return s.slice(0, max) + '\u2026[truncated]';
}

function localeOf(locale) { return locale === 'zh' ? 'zh' : 'en'; }

function renderChange(c, options = {}) {
  const zh = localeOf(options.locale) === 'zh';
  const t = (en, cn) => (zh ? cn : en);
  const file = c && c.file ? c.file : '(unknown)';
  const tool = c && c.tool ? t(' (tool: ' + c.tool + ')', '\uff08\u5de5\u5177\uff1a' + c.tool + '\uff09') : '';
  const idx = c && c.editIndex > 1 ? t(' (edit #' + c.editIndex + ')', '\uff08\u7b2c ' + c.editIndex + ' \u5904\uff09') : '';
  const head = BT + file + BT + tool + idx;
  const body = [];
  if (c && typeof c.shellCommand === 'string' && c.shellCommand) {
    body.push(t('Shell command executed in this turn:', '\u672c\u8f6e\u6267\u884c\u7684\u547d\u4ee4\uff1a'));
    body.push(FENCE);
    body.push(clip(c.shellCommand, DEFAULTS.commandMaxChars));
    body.push(FENCE);
  }
  if (c && c.before !== null && c.before !== undefined) {
    body.push(t('Before:', '\u6539\u52a8\u524d\u7247\u6bb5\uff1a'));
    body.push(FENCE);
    body.push(clip(c.before, DEFAULTS.beforeMaxChars));
    body.push(FENCE);
  }
  if (c && c.after !== null && c.after !== undefined) {
    body.push(t('After / current content:', '\u6539\u52a8\u540e / \u5f53\u524d\u5185\u5bb9\uff1a'));
    body.push(FENCE);
    body.push(clip(c.after, DEFAULTS.afterMaxChars));
    body.push(FENCE);
  } else if (!(c && typeof c.shellCommand === 'string' && c.shellCommand)) {
    body.push(t('(Content not provided: file path only. Read the file yourself.)', '\uff08\u5185\u5bb9\u672a\u63d0\u4f9b\uff1a\u4ec5\u6587\u4ef6\u8def\u5f84\uff0c\u8bf7\u81ea\u884c\u67e5\u770b\u8be5\u6587\u4ef6\u3002\uff09'));
  }
  return head + '\n' + body.join('\n');
}

function listingLine(c, locale) {
  const zh = locale === 'zh';
  const file = c && c.file ? c.file : '(shell)';
  const idx = c && c.editIndex > 1 ? (zh ? '\uff08\u7b2c ' + c.editIndex + ' \u5904\uff09' : ' (edit #' + c.editIndex + ')') : '';
  const shell = c && c.shellCommand ? (zh ? '\uff08\u547d\u4ee4\u5df2\u6267\u884c\uff09' : ' (shell command executed)') : '';
  return '- ' + BT + file + BT + idx + shell;
}

function buildReviewPromptCore(changes, workspace, totalCount, options = {}) {
  const zh = localeOf(options.locale) === 'zh';
  const t = (en, cn) => (zh ? cn : en);
  const list = Array.isArray(changes) ? changes : [];
  const total = typeof totalCount === 'number' && totalCount > 0 ? totalCount : list.length;
  const omitted = Math.max(0, total - list.length);
  const hints = normalizeAttentionHints(options.attentionHints);
  const lines = [];
  if (zh) {
    lines.push('\u4f60\u662f\u72ec\u7acb\u4ee3\u7801\u5ba1\u67e5\u8005\u3002\u4e0b\u9762\u662f\u4e00\u8f6e\u5bf9\u8bdd\u7ed3\u675f\u540e\u6536\u96c6\u5230\u7684\u4ee3\u7801\u76f8\u5173\u6539\u52a8\u3002\u8bf7\u5224\u65ad\u8fd9\u4e9b\u6539\u52a8\u91cc\u6709\u6ca1\u6709\u771f\u5b9e\u7f3a\u9677\uff0c\u5e76\u7ed9\u51fa\u7ed3\u8bba\u3002');
    lines.push('');
    lines.push('## \u786c\u6027\u7ea6\u675f\uff08\u91cd\u8981\uff09');
    lines.push('- \u53ef\u4ee5\u76f4\u63a5\u8bfb\u6587\u4ef6\u3001\u7528 grep \u770b\u4e0a\u4e0b\u6587\uff1b\u7ed3\u8bba\u5fc5\u987b\u5efa\u7acb\u5728\u4f60\u5b9e\u9645\u770b\u8fc7\u7684\u4ee3\u7801\u4e0a\u3002');
    lines.push('- \u4f18\u5148\u770b\u4e0b\u9762\u7684 diff\uff1bdiff \u4e0d\u8db3\u4ee5\u5224\u65ad\u65f6\uff0c\u53bb\u8bfb\u6539\u52a8\u6240\u5728\u7684\u90a3\u4e2a\u51fd\u6570\u5168\u6587\u3002');
    lines.push('- \u9700\u8981\u590d\u73b0\u624d\u5199\u811a\u672c/\u8dd1\u6d4b\u8bd5\uff1b\u4e0d\u8981\u4e3a\u4e86\u300c\u505a\u5b8c\u6574\u5ba1\u67e5\u300d\u628a\u6574\u4e2a\u4ed3\u5e93\u8bfb\u4e00\u904d\u3002');
    lines.push('- \u6ca1\u770b\u8fc7\u7684\u90e8\u5206\u5728 reason \u91cc\u8bf4\u6e05\u3002');
    lines.push('');
    lines.push('## \u5de5\u4f5c\u533a');
    lines.push(BT + (workspace || '(unknown)') + BT);
    lines.push('');
    if (omitted > 0) {
      lines.push('## \u6539\u52a8\uff08\u5171 ' + total + ' \u9879\uff0c\u672c\u6b21\u53ea\u5217\u51fa\u524d ' + list.length + ' \u9879\uff09');
      lines.push('');
      lines.push('**\u8fd8\u6709 ' + omitted + ' \u9879\u56e0\u6570\u91cf\u4e0a\u9650\u6ca1\u6709\u5217\u51fa** \u2014\u2014 \u4f60\u7684\u7ed3\u8bba\u53ea\u8986\u76d6\u4e0b\u9762\u8fd9\u4e9b\uff0c\u8bf7\u5728 reason \u91cc\u8bf4\u660e\u8fd9\u4e00\u70b9\u3002');
    } else {
      lines.push('## \u6539\u52a8\uff08\u5171 ' + total + ' \u9879\uff09');
    }
    for (const c of list) { lines.push(''); lines.push('### ' + renderChange(c, { locale: 'zh' })); }
    lines.push('');
    if (hints.length > 0) {
      lines.push('## \u6ce8\u610f\u63d0\u793a');
      for (const h of hints) lines.push('- ' + h);
      lines.push('');
    }
    lines.push('## \u5ba1\u67e5\u8981\u6c42');
    lines.push('- \u8fb9\u754c\uff1a\u7a7a\u503c / 0 / \u8d1f\u6570 / \u8d85\u9650 / off-by-one');
    lines.push('- \u5931\u8d25\u8def\u5f84\uff1a\u7c7b\u578b\u9519\u3001\u5b57\u6bb5\u7f3a\u3001IO \u5931\u8d25\u3001\u7f51\u7edc\u5931\u8d25\u3001\u6743\u9650\u62d2\u7edd');
    lines.push('- \u5e76\u53d1\u4e0e\u91cd\u590d\u8c03\u7528');
    lines.push('- \u56de\u5f52\uff1a\u6709\u6ca1\u6709\u8ba9\u522b\u5904\u65e2\u6709\u903b\u8f91\u5931\u6548');
    lines.push('- \u7528\u6237\u4f1a\u600e\u4e48\u7528\u9519\u5b83');
    lines.push('- \u8bbe\u8ba1\u9519\u4f4d\u4e0e\u5047\u7eff\u7684\u9a8c\u8bc1');
    lines.push('');
    lines.push('## \u8f93\u51fa\u683c\u5f0f\uff08\u5fc5\u987b\u4e25\u683c\u662f\u8fd9\u4e2a JSON\uff0c\u4e0d\u8981\u522b\u7684\u5185\u5bb9\uff09');
    lines.push(FENCE + 'json');
    lines.push('{"verdict":"pass|fail|no_code","reason":"\u4e00\u53e5\u8bdd\u603b\u7ed3","findings":[{"severity":"high|medium|low","file":"\u8def\u5f84","problem":"\u95ee\u9898","fix":"\u600e\u4e48\u4fee"}]}');
    lines.push(FENCE);
    lines.push('');
    lines.push('**JSON \u5b57\u7b26\u4e32\u5185\u90e8\u4e0d\u8981\u51fa\u73b0\u672a\u8f6c\u4e49\u7684\u53cc\u5f15\u53f7**\uff1a\u9700\u8981\u5f15\u7528\u4ee3\u7801\u6216\u672f\u8bed\u65f6\u7528\u300c\u300d\u6216\u5355\u5f15\u53f7\u5305\u8d77\u6765\u3002');
    lines.push('');
    lines.push('\u5224\u5b9a\u53e3\u5f84\uff1a');
    lines.push('- ' + BT + 'pass' + BT + ' \u2014\u2014 \u9010\u9879\u770b\u8fc7\uff0c\u6ca1\u6709\u771f\u5b9e\u95ee\u9898\uff08\u5fc5\u987b\u771f\u7684\u770b\u8fc7\uff09');
    lines.push('- ' + BT + 'fail' + BT + ' \u2014\u2014 \u81f3\u5c11\u4e00\u4e2a finding \u4f1a\u5bfc\u81f4\u9519\u8bef\u884c\u4e3a\uff1bfindings \u5fc5\u987b\u5177\u4f53\u5230\u6587\u4ef6\u548c\u73b0\u8c61');
    lines.push('- ' + BT + 'no_code' + BT + ' \u2014\u2014 \u8fd9\u6279\u6539\u52a8\u91cc\u6ca1\u6709\u53ef\u6267\u884c\u8bed\u4e49\uff08\u7eaf\u6587\u6863/\u6570\u636e\uff09');
    return lines.join('\n');
  }
  lines.push('You are an independent code reviewer. Below are the code-related changes collected at the end of one agent turn.');
  lines.push('Decide whether these changes contain real defects and give a verdict.');
  lines.push('');
  lines.push('## Hard constraints (important)');
  lines.push('- You may read files and grep for context; every conclusion must be based on code you actually inspected.');
  lines.push('- Prefer the diffs below; when a diff is not enough, read the full function that contains the change.');
  lines.push('- Write a quick script or run a test only to reproduce a suspected defect; do NOT audit the whole repository.');
  lines.push('- State in reason what you did not inspect.');
  lines.push('');
  lines.push('## Workspace');
  lines.push(BT + (workspace || '(unknown)') + BT);
  lines.push('');
  if (omitted > 0) {
    lines.push('## Changes (' + total + ' in total; only the first ' + list.length + ' are listed)');
    lines.push('');
    lines.push('**' + omitted + ' more item(s) were not listed because of the count limit** \u2014 your verdict only covers the items below; say so in reason.');
  } else {
    lines.push('## Changes (' + total + ' in total)');
  }
  for (const c of list) { lines.push(''); lines.push('### ' + renderChange(c, { locale: 'en' })); }
  lines.push('');
  if (hints.length > 0) {
    lines.push('## Attention hints');
    for (const h of hints) lines.push('- ' + h);
    lines.push('');
  }
  lines.push('## Review focus');
  lines.push('- Boundary cases: null / 0 / negative numbers / oversized input / off-by-one');
  lines.push('- Failure paths: wrong types, missing fields, IO/network/permission failures');
  lines.push('- Concurrency, re-entrancy and repeated calls');
  lines.push('- Regressions: could this break existing behaviour elsewhere?');
  lines.push('- How would a caller misuse this?');
  lines.push('- Design mismatches and tests that only look green');
  lines.push('');
  lines.push('## Output format (strict: a single JSON object, nothing else)');
  lines.push(FENCE + 'json');
  lines.push('{"verdict":"pass|fail|no_code","reason":"one-sentence summary","findings":[{"severity":"high|medium|low","file":"path","problem":"what is wrong","fix":"how to fix"}]}');
  lines.push(FENCE);
  lines.push('');
  lines.push('**Do not put unescaped double quotes inside JSON strings**: wrap code or terms in single quotes instead.');
  lines.push('(A bare double quote inside reason makes the whole JSON invalid and the verdict would be discarded.)');
  lines.push('');
  lines.push('Verdict meanings:');
  lines.push('- ' + BT + 'pass' + BT + ' \u2014 you inspected every listed change and found no real defect (only if you actually inspected them)');
  lines.push('- ' + BT + 'fail' + BT + ' \u2014 at least one finding causes wrong behaviour; findings must name the file and the symptom');
  lines.push('- ' + BT + 'no_code' + BT + ' \u2014 this batch has no executable semantics (docs/data only)');
  return lines.join('\n');
}

function reviewPrompt(changes, workspace, totalCount, options = {}) {
  return buildReviewPromptCore(changes, workspace, totalCount, options);
}

function createReminder(options = {}) {
  const list = Array.isArray(options.changes) ? options.changes : [];
  const total = typeof options.total === 'number' && options.total >= 0 ? options.total : list.length;
  const more = Math.max(0, total - list.length);
  const unexpanded = Number.isFinite(options.unexpanded) && options.unexpanded > 0 ? Math.floor(options.unexpanded) : 0;
  const locale = localeOf(options.locale);
  const hints = normalizeAttentionHints(options.attentionHints);
  const lines = [];
  if (locale === 'zh') {
    lines.push('\u3010\u5ba1\u67e5\u5f85\u529e\u3011\u81ea\u4e0a\u6b21\u63d0\u9192\u4ee5\u6765\u6539\u52a8\u4e86 ' + total + ' \u5904\u4ee3\u7801\u76f8\u5173\u5bf9\u8c61\uff1a');
    lines.push('');
    for (const c of list) lines.push(listingLine(c, 'zh'));
    if (more > 0) { lines.push(''); lines.push('\uff08\u8fd8\u6709 ' + more + ' \u9879\u672a\u5217\u51fa\uff09'); }
    if (unexpanded > 0) { lines.push(''); lines.push('\uff08\u53e6\u6709 ' + unexpanded + ' \u9879\u56e0\u6570\u91cf/\u6df1\u5ea6\u4e0a\u9650\u672a\u5c55\u5f00\uff0c\u4e0a\u9762\u7684\u6e05\u5355\u4e0d\u5b8c\u6574\uff09'); }
    lines.push('');
    if (hints.length > 0) {
      lines.push('\u6ce8\u610f\u63d0\u793a\uff1a');
      for (const h of hints) lines.push('- ' + h);
      lines.push('');
    }
    lines.push('**\u8981\u4e0d\u8981\u5ba1\uff0c\u7531\u4f60\u5224\u65ad** \u2014\u2014 \u53ea\u6539\u6ce8\u91ca/\u683c\u5f0f\u3001\u6216\u6539\u52a8\u660e\u663e\u65e0\u98ce\u9669\u65f6\u53ef\u4ee5\u8df3\u8fc7\uff0c\u8df3\u8fc7\u5c31\u4e0d\u5fc5\u505a\u4efb\u4f55\u4e8b\u3002');
    lines.push('**\u8981\u5ba1\u5c31\u81ea\u5df1\u8d77\u5b50\u4ee3\u7406/reviewer**\uff08subagent / subagent_fork \u6216\u4f60\u6240\u5728\u6846\u67b6\u7684\u540c\u7b49\u673a\u5236\uff09\uff0c\u4e0d\u8981\u53ea\u8bf4\u300c\u6211\u4f1a\u5ba1\u300d\u800c\u4e0d\u52a8\u624b\uff1b\u540c\u4e00\u6279\u6539\u52a8\u5c3d\u91cf\u590d\u7528\u540c\u4e00\u4e2a\u5ba1\u67e5\u4f1a\u8bdd\u3002');
    lines.push('**\u52a8\u624b\u524d\u5148\u53ec\u56de**\uff1a\u62ff\u8fd9\u8f6e\u6539\u52a8\u7684\u6587\u4ef6\u540d/\u6a21\u5757\u540d\u53bb\u4f60\u7684\u8bb0\u5fc6\u5e93\u53ec\u56de\u76f8\u5173\u7ecf\u9a8c\uff0c\u770b\u770b\u8fd9\u6761\u8def\u4ee5\u524d\u8e29\u8fc7\u7684\u5751\u3002');
    lines.push('\u5ba1\u67e5\u8303\u56f4\uff1abug / \u4e0e\u8bbe\u8ba1\u7684\u9519\u914d / **\u65e7\u903b\u8f91\u662f\u5426\u88ab\u5f04\u574f\uff08\u56de\u5f52\uff09** / **\u9a8c\u8bc1\u662f\u5426\u5047\u7eff** / \u5931\u8d25\u8def\u5f84\u4e0e\u5e76\u53d1\u526f\u4f5c\u7528 / \u8bbe\u8ba1\u672c\u8eab\u5bf9\u4e0d\u5bf9\u3002');
    lines.push('**\u5ba1\u5b8c\u7684\u7f3a\u9677\u8981\u5165\u6599**\uff1a\u6bcf\u6293\u5230\u4e00\u4e2a\u771f\u7f3a\u9677\uff0c\u6309\u300c\u73b0\u8c61 / \u5b9e\u6d4b / \u6839\u56e0 / \u9632\u6cd5\u300d\u56db\u680f\u5199\u8fdb\u4f60\u7684\u9519\u8bef\u8d26\u672c\u3002');
    lines.push('\u5ba1\u5b8c\u628a\u7ed3\u8bba\u544a\u8bc9\u7528\u6237\uff1b\u53d1\u73b0\u771f\u7f3a\u9677\u5c31\u4fee\uff0c\u4e0d\u8981\u53ea\u62a5\u544a\u3002');
    return lines.join('\n');
  }
  lines.push('[Review reminder] ' + total + ' code-related change(s) modified since the last reminder:');
  lines.push('');
  for (const c of list) lines.push(listingLine(c, 'en'));
  if (more > 0) { lines.push(''); lines.push('(' + more + ' more item(s) not listed)'); }
  if (unexpanded > 0) { lines.push(''); lines.push('(Another ' + unexpanded + ' item(s) were not expanded because of count/depth limits; the list above is incomplete.)'); }
  lines.push('');
  if (hints.length > 0) {
    lines.push('Attention hints:');
    for (const h of hints) lines.push('- ' + h);
    lines.push('');
  }
  lines.push('**Whether to review is your call** \u2014 skip if only comments/formatting changed or the change is clearly risk-free; skipping means no further action.');
  lines.push('**If you review, launch a reviewer yourself** (e.g. subagent / subagent_fork or the equivalent in your framework) instead of only saying you will; reuse the same reviewer session for the same batch of changes.');
  lines.push('**Recall first**: use the changed file/module names to recall relevant lessons from your memory/experience store; a quick recall is cheaper than guessing.');
  lines.push('Review scope: bugs / design mismatches / **regressions (old behaviour broken)** / **false-green tests** / failure paths and concurrency side effects / whether the design itself is right.');
  lines.push('**Log real defects**: for every real defect, record symptom / evidence / root cause / prevention in your mistake ledger.');
  lines.push('Tell the user the conclusion; fix real defects instead of only reporting them.');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Attention hints (generic, storage-agnostic)
// ---------------------------------------------------------------------------

function normalizeAttentionHints(raw) {
  const out = [];
  const visit = (v, label) => {
    if (v === undefined || v === null) return;
    if (typeof v === 'string') { const s = v.trim(); if (s) out.push(label ? label + ': ' + s : s); return; }
    if (Array.isArray(v)) { for (const item of v) visit(item, label); return; }
    if (typeof v === 'object') {
      if (typeof v.text === 'string' || typeof v.summary === 'string') { visit(v.text || v.summary, label || (typeof v.label === 'string' ? v.label : undefined)); return; }
      for (const k of Object.keys(v)) visit(v[k], k);
    }
  };
  visit(raw, undefined);
  return out.slice(0, 50);
}

// ---------------------------------------------------------------------------
// Verdict parsing
// ---------------------------------------------------------------------------

function normalizeVerdict(v) {
  const s = String(v === undefined || v === null ? '' : v).trim().toLowerCase();
  return s === 'pass' || s === 'fail' || s === 'no_code' ? s : 'unparsed';
}

function lenientField(raw, name) {
  const m = new RegExp('"' + name + '"\\s*:\\s*"', 'i').exec(raw);
  if (!m) return '';
  const start = m.index + m[0].length;
  const rest = raw.slice(start);
  const nextField = rest.search(/"?\s*,?\s*"(?:findings|verdict|reason)"\s*:/i);
  const segment = nextField >= 0 ? rest.slice(0, nextField) : rest;
  return segment.replace(/"?\s*\}?\s*$/, '').trim();
}

function lenientArray(raw, name) {
  const at = raw.indexOf('"' + name + '"');
  if (at < 0) return null;
  const left = raw.indexOf('[', at);
  if (left < 0) return null;
  const right = raw.lastIndexOf(']');
  if (right <= left) return null;
  return raw.slice(left, right + 1);
}

/**
 * Parse a reviewer's text output into {verdict, reason, findings}.
 * Tolerant, never throws. verdict is one of pass | fail | no_code | unparsed.
 */
function parseVerdict(text) {
  const raw = String(text === undefined || text === null ? '' : text);
  const tryParse = (s) => {
    try {
      const o = JSON.parse(s);
      if (o && typeof o === 'object' && !Array.isArray(o)) return o;
    } catch { /* keep trying */ }
    return null;
  };
  let obj = tryParse(raw.trim());
  if (!obj) {
    for (const m of raw.matchAll(/\u0060\u0060\u0060(?:json)?\s*([\s\S]*?)\u0060\u0060\u0060/gi)) {
      obj = tryParse(m[1].trim());
      if (obj) break;
    }
  }
  if (!obj) {
    for (let start = raw.lastIndexOf('{'); start >= 0; start = raw.lastIndexOf('{', start - 1)) {
      for (let end = raw.lastIndexOf('}'); end > start; end = raw.lastIndexOf('}', end - 1)) {
        obj = tryParse(raw.slice(start, end + 1));
        if (obj) break;
      }
      if (obj) break;
      if (start === 0) break;
    }
  }
  if (!obj) {
    const m = raw.match(/"verdict"\s*:\s*"(pass|fail|no_code)"/i);
    if (m) {
      const verdict = m[1].toLowerCase();
      const reason = lenientField(raw, 'reason');
      let findings = [];
      const arr = lenientArray(raw, 'findings');
      if (arr) {
        try {
          const parsed = JSON.parse(arr);
          if (Array.isArray(parsed)) findings = parsed.filter((f) => f && typeof f === 'object');
        } catch { /* verdict and reason are still usable */ }
      }
      return { verdict, reason: reason.slice(0, 2000), findings };
    }
  }
  if (!obj) {
    const natural = raw.match(/(?:\u7ed3\u8bba|\u5224\u5b9a|\u5224\u51b3|verdict)\s*(?:\u4e0d\u53d8|\u4ecd\u7136\u662f|\u662f)?\s*[\uff1a:]\s*[\u0060'"\s]*(pass|fail|no_code)\b/i);
    if (natural) return { verdict: natural[1].toLowerCase(), reason: raw.trim().slice(0, 2000), findings: [] };
  }
  if (!obj) return { verdict: 'unparsed', reason: raw.slice(0, 400), findings: [] };
  const verdict = normalizeVerdict(obj.verdict);
  return {
    verdict,
    reason: typeof obj.reason === 'string' ? obj.reason : '',
    findings: Array.isArray(obj.findings) ? obj.findings.filter((f) => f && typeof f === 'object') : [],
  };
}

function normalizeReport(report) {
  if (typeof report === 'string') return { verdict: normalizeVerdict(report), reason: '', findings: [] };
  if (!report || typeof report !== 'object') return { verdict: 'unparsed', reason: '', findings: [] };
  return {
    verdict: normalizeVerdict(report.verdict),
    reason: typeof report.reason === 'string' ? report.reason : '',
    findings: Array.isArray(report.findings) ? report.findings.filter((f) => f && typeof f === 'object') : [],
  };
}

/**
 * Merge several parsed verdict reports into one.
 * Precedence: fail > unparsed > pass > no_code. Findings are concatenated and de-duplicated.
 */
function mergeVerdicts(reports) {
  const list = (Array.isArray(reports) ? reports : [reports]).map(normalizeReport);
  if (list.length === 0) return { verdict: 'unparsed', reason: '', findings: [] };
  let fail = false, unparsed = false, pass = false, noCode = false;
  const findings = [];
  const seen = new Set();
  const reasons = [];
  for (const r of list) {
    if (r.verdict === 'fail') fail = true;
    else if (r.verdict === 'unparsed') unparsed = true;
    else if (r.verdict === 'pass') pass = true;
    else if (r.verdict === 'no_code') noCode = true;
    if (r.reason.trim()) reasons.push(r.reason.trim());
    for (const f of r.findings) {
      const key = JSON.stringify([f.severity || '', f.file || '', f.problem || '']);
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push(f);
    }
  }
  const verdict = fail ? 'fail' : unparsed ? 'unparsed' : pass ? 'pass' : noCode ? 'no_code' : 'unparsed';
  return { verdict, reason: reasons.join(' | ').slice(0, 4000), findings };
}

const merge = mergeVerdicts;

// ---------------------------------------------------------------------------
// Git helpers (read-only; optional for the gate)
// ---------------------------------------------------------------------------

function repoRootOf(dir) {
  try {
    const out = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: dir || process.cwd(), encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const s = String(out || '').trim();
    return s ? path.resolve(s) : null;
  } catch {
    return null;
  }
}

function contentFingerprint(file) {
  try {
    const st = fs.statSync(file);
    if (st.isDirectory()) {
      const names = [];
      const walk = (d, rel) => {
        for (const child of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, child.name);
          if (child.isDirectory()) walk(p, rel + child.name + '/');
          else { try { const s = fs.statSync(p); names.push(rel + child.name + ':' + s.size + ':' + s.mtimeMs); } catch { names.push(rel + child.name + ':?'); } }
        }
      };
      walk(file, '');
      names.sort();
      return 'dir:' + crypto.createHash('sha1').update(names.join('|')).digest('hex');
    }
    return 'file:' + crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return 'missing';
  }
}

/**
 * List files changed in a git working tree (or since a ref).
 * Read-only. Returns an array of absolute paths, or null when git cannot answer.
 *
 * @param {string} dir directory inside a git repository
 * @param {{since?: string, baseline?: Map<string, Map<string, string>>, baselineKey?: string}} [options]
 */
function gitChangedFiles(dir, options = {}) {
  if (!dir) return null;
  const root = repoRootOf(dir) || path.resolve(dir);
  let out;
  try {
    if (options.since) {
      out = execFileSync('git', ['--no-optional-locks', '-C', root, 'diff', '--name-only', '-z', '--diff-filter=ACMR', String(options.since)], {
        encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
      });
    } else {
      out = execFileSync('git', ['--no-optional-locks', '-C', root, 'status', '--porcelain', '-z', '--untracked-files=normal'], {
        encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
      });
    }
  } catch {
    return null;
  }
  const files = [];
  const seen = new Set();
  const add = (p) => { const abs = path.resolve(root, p); if (!seen.has(abs)) { seen.add(abs); files.push(abs); } };
  if (options.since) {
    for (const f of String(out).split('\0')) if (f) add(f);
  } else {
    const fields = String(out).split('\0');
    for (let i = 0; i < fields.length; i += 1) {
      const entry = fields[i];
      if (entry.length < 4) continue;
      const status = entry.slice(0, 2);
      const raw = entry.slice(3);
      if (raw) add(raw);
      if (status.startsWith('R') || status.startsWith('C')) i += 1;
    }
  }
  if (options.baseline && typeof options.baseline.get === 'function') {
    const key = String(options.baselineKey === undefined ? '' : options.baselineKey) + '\u0000' + root;
    const base = options.baseline.get(key);
    const fresh = new Map();
    const changed = [];
    for (const file of files) {
      const fp = contentFingerprint(file);
      fresh.set(file, fp);
      if (!base || base.get(file) !== fp) changed.push(file);
    }
    options.baseline.set(key, fresh);
    return changed;
  }
  return files;
}

// ---------------------------------------------------------------------------
// Gate
// ---------------------------------------------------------------------------

function intOpt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function compileIgnore(ignore) {
  const items = ignore === undefined || ignore === null ? [] : (Array.isArray(ignore) ? ignore : [ignore]);
  const matchers = [];
  for (const item of items) {
    if (typeof item === 'function') {
      matchers.push((file, change) => { try { return item(file, change) === true; } catch { return false; } });
    } else if (item instanceof RegExp) {
      const re = new RegExp(item.source, item.flags.replace(/[gy]/g, ''));
      matchers.push((file) => re.test(String(file).replace(/\\/g, '/')));
    } else if (typeof item === 'string' && item) {
      const needle = item.replace(/\\/g, '/').toLowerCase();
      matchers.push((file) => String(file).replace(/\\/g, '/').toLowerCase().includes(needle));
    }
  }
  return matchers;
}

function deepClone(v) { try { return structuredClone(v); } catch { return JSON.parse(JSON.stringify(v)); } }

function summarizeChange(c) {
  return {
    file: c.file,
    tool: c.tool || null,
    source: c.source || null,
    editIndex: c.editIndex || 0,
    hasBefore: c.before !== null && c.before !== undefined,
    hasAfter: c.after !== null && c.after !== undefined,
    shellCommand: typeof c.shellCommand === 'string' ? true : false,
    deleted: c.deleted === true,
  };
}

/**
 * Create a review gate.
 *
 * @param {object} [options]
 * @param {string} [options.cwd] base directory for relative paths (default process.cwd())
 * @param {number} [options.maxFiles=30] max changes listed per reminder
 * @param {number} [options.maxDepth=4] directory expansion depth limit
 * @param {number} [options.maxReviewsPerTurn=2] max reminders per session+turn (self-steer loop guard)
 * @param {Array<RegExp|string|Function>|RegExp|string|Function} [options.ignore] extra ignore policy
 * @param {(file: string, change: object) => boolean} [options.isReviewable] replaces the default classifier
 * @param {Function} [options.extractChanges] custom tool-call extractor; return undefined to fall back,
 *   null/[] to suppress, or a change/array of changes
 * @param {'en'|'zh'|Function} [options.promptLocale='en'] locale or ({sessionId,turnId,total,listed}) => locale
 * @param {(text: string, ctx: object) => object|string} [options.verdictParser] replaces parseVerdict
 * @param {Function|object|string|string[]} [options.attentionHints] generic hints provider
 * @param {boolean|Function} [options.git=false] discover shell-written files via git (or custom resolver)
 * @param {Function} [options.now] clock
 */
function createReviewGate(options = {}) {
  if (!options || typeof options !== 'object') throw new TypeError('createReviewGate requires an options object');
  const cwd = path.resolve(options.cwd || process.cwd());
  const maxFiles = intOpt(options.maxFiles, DEFAULTS.maxFiles);
  const maxDepth = intOpt(options.maxDepth, DEFAULTS.maxDepth);
  const maxReviewsPerTurn = intOpt(options.maxReviewsPerTurn, DEFAULTS.maxReviewsPerTurn);
  const localePolicy = options.promptLocale === undefined || options.promptLocale === null ? DEFAULTS.promptLocale : options.promptLocale;
  const usesCustomClassifier = typeof options.isReviewable === 'function';
  const isReviewablePolicy = usesCustomClassifier ? options.isReviewable : (file) => isReviewable(file);
  const ignoreMatchers = compileIgnore(options.ignore);
  const extractPolicy = typeof options.extractChanges === 'function' ? options.extractChanges : null;
  const verdictPolicy = typeof options.verdictParser === 'function' ? options.verdictParser : parseVerdict;
  const hintsPolicy = options.attentionHints === undefined ? null : options.attentionHints;
  const gitPolicy = options.git === undefined ? false : options.git;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const onInternalError = typeof options.onError === 'function' ? options.onError : null;

  const batches = new Map(); // key -> { sessionId, turnId, changes: Map, order: [] }
  const reviews = new Map(); // key -> count
  const gitBaseline = new Map();
  const stats = { recorded: 0, duplicates: 0, reminders: 0, ignored: 0, blockedByLimit: 0, silent: 0, toolCalls: 0 };

  function keyOf(sessionId, turnId) { return String(sessionId) + '\u0000' + String(turnId); }
  function reportInternal(context, err) {
    if (!onInternalError) return;
    try { onInternalError({ context, error: err && err.message ? err.message : String(err) }); } catch { /* ignore */ }
  }
  function batchOf(sessionId, turnId) {
    const key = keyOf(sessionId, turnId);
    let b = batches.get(key);
    if (!b) { b = { sessionId, turnId, changes: new Map(), order: [] }; batches.set(key, b); }
    return b;
  }
  function pruneCounters() {
    const cap = Math.max(64, maxReviewsPerTurn * 32);
    while (reviews.size > cap) { const first = reviews.keys().next().value; reviews.delete(first); }
  }

  function resolveFile(file) {
    if (file === '(shell)') return file;
    return path.isAbsolute(file) ? path.normalize(file) : path.resolve(cwd, file);
  }

  /**
   * Record a single change without going through tool-call extraction.
   * @param {string} file
   * @param {{source?: string, tool?: string, before?: string|null, after?: string|null,
   *   shellCommand?: string, sessionId?: string, turnId?: string, editIndex?: number}} [meta]
   */
  function recordChange(file, meta = {}) {
    if (typeof file !== 'string' || file.trim() === '') throw new TypeError('recordChange requires a non-empty file path string');
    const m = meta && typeof meta === 'object' ? meta : {};
    const sessionId = m.sessionId === undefined ? 'default' : m.sessionId;
    const turnId = m.turnId === undefined ? 'default' : m.turnId;
    const resolved = resolveFile(file.trim());
    const shellCommand = typeof m.shellCommand === 'string' && m.shellCommand ? m.shellCommand : undefined;
    const before = typeof m.before === 'string' ? m.before : null;
    const after = typeof m.after === 'string' ? m.after : null;
    const tool = typeof m.tool === 'string' && m.tool ? m.tool : null;
    const source = typeof m.source === 'string' && m.source ? m.source : 'manual';
    const b = batchOf(sessionId, turnId);
    const dedupe = JSON.stringify([resolved, shellCommand || '', before, after]);
    if (b.changes.has(dedupe)) { stats.duplicates++; return { recorded: false, duplicate: true, sessionId, turnId }; }
    let editIndex;
    if (Number.isInteger(m.editIndex) && m.editIndex > 0) editIndex = m.editIndex;
    else {
      let count = 0;
      for (const c of b.changes.values()) if (c.file === resolved && !c.shellCommand) count++;
      editIndex = count + 1;
    }
    const change = { file: resolved, tool, source, before, after, editIndex };
    if (shellCommand) { change.shellCommand = shellCommand; change.editIndex = 0; change.file = '(shell)'; }
    if (m.deleted === true) change.deleted = true;
    if (m.fromDirectory) change.fromDirectory = m.fromDirectory;
    b.changes.set(dedupe, change);
    b.order.push(dedupe);
    stats.recorded++;
    return { recorded: true, change: deepClone(change), sessionId, turnId };
  }

  /**
   * Record changes produced by a tool call. Never throws.
   * @param {{name?: string, input?: any, output?: any, isError?: boolean, sessionId?: string, turnId?: string, cwd?: string}} toolCall
   */
  function trackToolCall(toolCall) {
    const out = { recorded: 0, duplicates: 0, changes: [], sessionId: 'default', turnId: 'default' };
    try {
      if (!toolCall || typeof toolCall !== 'object') return out;
      const name = typeof toolCall.name === 'string' ? toolCall.name : '';
      out.sessionId = toolCall.sessionId === undefined ? 'default' : toolCall.sessionId;
      out.turnId = toolCall.turnId === undefined ? 'default' : toolCall.turnId;
      stats.toolCalls++;
      if (toolCall.isError === true) return out;
      if (toolCall.output && typeof toolCall.output === 'object' && toolCall.output.isError === true) return out;
      let input = toolCall.input;
      if (typeof input === 'string') {
        const lower = name.toLowerCase();
        if (SHELL_TOOLS.has(lower)) input = { command: input };
        else if (lower === 'apply_patch') input = { patch: input };
      }
      const normalizedCall = { name, input, output: toolCall.output, isError: toolCall.isError === true };
      let extracted;
      if (extractPolicy) {
        let custom;
        try { custom = extractPolicy({ ...toolCall, name, input }, { cwd }); }
        catch (err) { reportInternal('extractChanges', err); custom = undefined; }
        if (custom === null) extracted = [];
        else if (custom !== undefined) {
          const arr = Array.isArray(custom) ? custom : [custom];
          extracted = arr.filter((c) => c && typeof c === 'object' && typeof c.file === 'string');
        }
      }
      if (extracted === undefined) extracted = extractChangesFromToolCall(normalizedCall, { cwd });
      for (const c of extracted) {
        if (!c || typeof c.file !== 'string' || !c.file.trim()) continue;
        const r = recordChange(c.file, {
          source: c.source || 'tool', tool: c.tool || name || undefined,
          before: c.before, after: c.after, shellCommand: c.shellCommand,
          editIndex: c.editIndex, deleted: c.deleted, sessionId: out.sessionId, turnId: out.turnId,
        });
        if (r.recorded) { out.recorded++; out.changes.push(r.change); } else if (r.duplicate) out.duplicates++;
      }
      return out;
    } catch (err) {
      reportInternal('trackToolCall', err);
      return out;
    }
  }

  /**
   * Decide at turn end whether to remind. Always cleans the batch for (sessionId, turnId).
   * @param {{sessionId?: string, turnId?: string, steer?: Function, notify?: Function, signal?: {aborted?: boolean}}} [payload]
   */
  function onTurnEnd(payload = {}) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const sessionId = p.sessionId === undefined ? 'default' : p.sessionId;
    const turnId = p.turnId === undefined ? 'default' : p.turnId;
    const key = keyOf(sessionId, turnId);
    const batch = batches.get(key);
    batches.delete(key); // cleanup first: a concurrent or repeated onTurnEnd can never re-read this batch
    if (p.signal && p.signal.aborted === true) {
      return { reminded: false, reason: 'aborted', sessionId, turnId };
    }
    let files = batch ? batch.order.map((k) => batch.changes.get(k)).filter(Boolean) : [];
    let unexpanded = 0;

    // Optional git discovery for shell writes.
    const shellEntries = files.filter((c) => typeof c.shellCommand === 'string' && c.shellCommand);
    if (shellEntries.length > 0 && gitPolicy) {
      let dirty = null;
      try {
        if (typeof gitPolicy === 'function') {
          dirty = gitPolicy({ cwd, sessionId, turnId, commands: shellEntries.map((c) => c.shellCommand) });
        } else {
          const root = repoRootOf(cwd);
          if (root) dirty = gitChangedFiles(root, { baseline: gitBaseline, baselineKey: sessionId });
        }
      } catch (err) { reportInternal('git', err); dirty = null; }
      if (Array.isArray(dirty) && dirty.length > 0) {
        files = files.filter((c) => !(typeof c.shellCommand === 'string' && c.shellCommand));
        const ex = expandDirs(dirty, maxDepth, maxFiles * 4);
        unexpanded += ex.skipped;
        for (const f of ex.files) {
          files.push({ file: path.resolve(cwd, f), tool: 'shell', source: 'git', before: null, after: null, editIndex: 0 });
        }
      }
    }

    // Expand directory entries recorded directly (or discovered via git).
    const expandedChanges = [];
    let budget = Math.max(1, maxFiles * 4);
    for (const c of files) {
      let isDir = false;
      if (c.file && c.file !== '(shell)' && !c.shellCommand) {
        try { isDir = fs.statSync(c.file).isDirectory(); } catch { isDir = false; }
      }
      if (!isDir) { expandedChanges.push(c); continue; }
      // Never walk generated/dependency directories under the default classifier.
      if (isIgnoredPath(c.file) && !usesCustomClassifier) { expandedChanges.push(c); continue; }
      const remaining = Math.max(0, budget - expandedChanges.length);
      const ex = expandDirs([c.file], maxDepth, remaining > 0 ? remaining : 1);
      unexpanded += ex.skipped;
      let addedFiles = 0;
      for (const f of ex.files) {
        if (f === c.file) { expandedChanges.push(c); continue; } // unreadable or limit placeholder: keep the directory entry
        expandedChanges.push({ file: f, tool: c.tool, source: c.source, before: null, after: null, editIndex: 0, fromDirectory: c.file });
        addedFiles++;
      }
      budget -= addedFiles;
    }

    const seen = new Set();
    const reviewable = [];
    let ignored = 0;
    let duplicates = 0;
    for (const c of expandedChanges) {
      if (!c || typeof c.file !== 'string') continue;
      const dedupe = c.file + '\u0000' + (c.editIndex || 0) + '\u0000' + (c.shellCommand || '');
      if (seen.has(dedupe)) { duplicates++; continue; }
      seen.add(dedupe);
      if (typeof c.shellCommand === 'string' && c.shellCommand) { reviewable.push(c); continue; }
      if (c.file === '(shell)') { reviewable.push(c); continue; }
      let skip = false;
      for (const m of ignoreMatchers) { if (m(c.file, c)) { skip = true; break; } }
      if (!skip) {
        let ok = true;
        try { ok = !!isReviewablePolicy(c.file, c); } catch (err) { reportInternal('isReviewable', err); ok = true; }
        skip = !ok;
      }
      if (skip) { ignored++; continue; }
      reviewable.push(c);
    }

    if (reviewable.length === 0) {
      // No code to review in this step: stay silent. The batch is already cleaned; any
      // review counter for this turn is intentionally kept (it is what bounds a self-steer loop).
      stats.silent++;
      return { reminded: false, reason: 'no_code_changes', sessionId, turnId, ignored, duplicates, unexpanded };
    }

    const done = reviews.get(key) || 0;
    if (done >= maxReviewsPerTurn) {
      stats.blockedByLimit++;
      return {
        reminded: false, reason: 'max_reviews_reached', sessionId, turnId,
        reviews: done, limit: maxReviewsPerTurn, total: reviewable.length, ignored, duplicates, unexpanded,
      };
    }

    const listed = reviewable.slice(0, maxFiles);
    const overflow = reviewable.length - listed.length;
    reviews.set(key, done + 1);
    pruneCounters();
    stats.reminders++;

    let locale = localePolicy;
    if (typeof locale === 'function') {
      try { locale = locale({ sessionId, turnId, total: reviewable.length, listed: listed.length, changes: listed.map(summarizeChange) }); }
      catch (err) { reportInternal('promptLocale', err); locale = 'en'; }
    }
    locale = locale === 'zh' ? 'zh' : 'en';

    let hints = [];
    let hintsError;
    if (typeof hintsPolicy === 'function') {
      try { hints = normalizeAttentionHints(hintsPolicy({ sessionId, turnId, changes: listed, total: reviewable.length })); }
      catch (err) { hintsError = err && err.message ? String(err.message) : String(err); reportInternal('attentionHints', err); }
    } else if (hintsPolicy) {
      hints = normalizeAttentionHints(typeof hintsPolicy === 'object' && typeof hintsPolicy.then === 'function' ? null : hintsPolicy);
    }

    const reminder = createReminder({ changes: listed, total: reviewable.length, unexpanded, locale, attentionHints: hints });
    const prompt = reviewPrompt(listed, cwd, reviewable.length, { locale, attentionHints: hints });
    const result = {
      reminded: true,
      reason: 'ok',
      sessionId,
      turnId,
      review: { index: done + 1, limit: maxReviewsPerTurn },
      total: reviewable.length,
      listed: listed.length,
      overflow,
      unexpanded,
      ignored,
      duplicates,
      locale,
      changes: listed.map(summarizeChange),
      files: listed.map((c) => c.file),
      reminder,
      prompt,
      attentionHints: hints,
    };
    if (hintsError !== undefined) result.hintsError = hintsError;
    if (overflow > 0) result.overflowFiles = reviewable.slice(maxFiles).map((c) => c.file);

    const delivery = {};
    if (typeof p.steer === 'function') {
      try { p.steer(reminder, result); } catch (err) { delivery.steerError = err && err.message ? String(err.message) : String(err); }
    }
    if (typeof p.notify === 'function') {
      try { p.notify(result); } catch (err) { delivery.notifyError = err && err.message ? String(err.message) : String(err); }
    }
    if (Object.keys(delivery).length > 0) result.delivery = delivery;
    return result;
  }

  function parseVerdictWithPolicy(text, ctx) {
    let report;
    try { report = verdictPolicy(String(text === undefined || text === null ? '' : text), ctx || {}); }
    catch (err) { return { verdict: 'unparsed', reason: 'verdict parser failed: ' + (err && err.message ? err.message : String(err)), findings: [] }; }
    return normalizeReport(report);
  }

  function getState() {
    const batchList = [];
    for (const [key, b] of batches) {
      batchList.push({ key, sessionId: b.sessionId, turnId: b.turnId, changes: b.order.map((k) => summarizeChange(b.changes.get(k))) });
    }
    const reviewList = [];
    for (const [key, count] of reviews) reviewList.push({ key, count });
    return { cwd, batches: batchList, reviews: reviewList, stats: { ...stats } };
  }

  function clear() {
    batches.clear();
    reviews.clear();
    gitBaseline.clear();
  }

  return {
    cwd,
    recordChange,
    trackToolCall,
    onTurnEnd,
    parseVerdict: parseVerdictWithPolicy,
    getState,
    clear,
    get options() { return { cwd, maxFiles, maxDepth, maxReviewsPerTurn, promptLocale: localePolicy, git: gitPolicy }; },
  };
}

module.exports = {
  VERSION,
  DEFAULTS,
  createReviewGate,
  isReviewable,
  isIgnoredPath,
  changeOf,
  extractChangesFromToolCall,
  expandDirs,
  looksLikeShellWrite,
  stripLiterals,
  nestedPayloads,
  renderChange,
  reviewPrompt,
  createReminder,
  normalizeAttentionHints,
  parseVerdict,
  normalizeVerdict,
  normalizeReport,
  mergeVerdicts,
  merge,
  gitChangedFiles,
  repoRootOf,
  contentFingerprint,
  MUTATING_TOOLS,
  SHELL_TOOLS,
  WRITE_TOOLS,
  EDIT_TOOLS,
  MULTI_EDIT_TOOLS,
  DELETE_TOOLS,
  UNREVIEWABLE_EXTENSIONS,
  REVIEWABLE_ALWAYS,
  IGNORED_PATH_SEGMENTS,
  CONFIG_NAME_HINT,
};
