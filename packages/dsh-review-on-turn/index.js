/**
 * dsh-review-on-turn —— **只提醒，不审查**。
 *
 * 设计契约（README.md:3-5、:24、:69）：
 *   在 turn 结束时，把「这一轮改了什么」交给主模型，**由它决定**要不要审查。
 *   插件只提醒，不执行审查；插件不持有任何子代理生命周期。
 *
 * ⚠️ 2026-11-12 恢复这条契约（此前被 2026-11-08 的「异步派发接线」破坏）：
 *   那次改动让插件在 turn-stopping 之后自己 startActivation 起 reviewer，
 *   同时把提醒文案改成「不需要你再转给常驻 reviewer」「不派发就不必做任何事」
 *   —— **模型被明确告知不要自己动手**。而派发那条路因为宿主没有 `start`
 *   （后改 startActivation）长期静默失败。两处叠加的净效果是：
 *   提醒一直在发，审查一次没发生，模型也不动手。
 *   现已删除：派发块、pendingReviews、persistPending/restorePending、
 *   reviewStalls 熔断、dispatchUnavailable 降级告警、.review-on-turn-pending.json。
 *   文案改成「要不要审由你判断；要审就自己起子代理；审完把结论告诉用户」。
 *
 * 两个钩子，职责严格分开：
 *   · `tools/post-execute` —— 只**记录**改了什么（热路径，零成本，不审）；
 *   · `agent/turn-stopping` —— 结算：没改代码静默放行；改了代码就 steer 一条提醒。
 *
 * 送达通道是 `agent.steer`（不是 additionalContexts）：turn-stopping 是 await 的，
 * steer 会让本轮多跑一个 step，主模型在那一步读到提醒后自己决定。
 *
 * 保留但**不在运行时调用**的导出函数（有单测覆盖，供手工诊断）：
 *   reviewPrompt / parseVerdict / reportText / extractText / makeUserMessage。
 * 其中 parseVerdict 的五层解析（含自然语言结论）仍测着——它只在「有人手工跑
 * reviewer」时用得上，是诊断工具而非流水线部件。
 */

/**
 * dsh-review-on-turn —— 在 **turn 结束**时统一判断要不要审查，而不是每次工具调用就审。
 *
 * ## 为什么换触发点（根因，不是补丁）
 *
 * 旧插件 `dsh-review-gate` 挂在 `tools/post-execute`：**每写一个文件就起一次审查**。
 * 实测 240 次审查里 **97 次（40%）结果是 `no_code`** —— reviewer 子代理被完整唤起
 * （一次独立 LLM 会话、超时上限 30 分钟），跑完发现"这一批没有代码可审"。
 * 那 40% 不是 reviewer 的问题，是**触发点选错了**：
 *
 *   · 工具调用粒度太细 —— 一轮对话改 5 个文件就起 5 次审查，而人只关心"这一轮改对没有"；
 *   · 没有"整批"概念 —— 每个触发点各自判断，无法回答"这一轮到底改了什么"；
 *   · 结论只能捎带在工具结果后面（`additionalContexts`）—— 通道别扭，
 *     一旦那次调用被过滤掉（写 `.md`/`.json`）结论就被抹掉（旧插件为此打过三个补丁）。
 *
 * 所以这里把触发点**上移一层**到 `agent/turn-stopping`：一轮结束、所有工具都跑完了，
 * 再看"这一轮改了什么、要不要审"。旧插件那三个补丁在这里**根本不存在**。
 *
 * ## C 方案（用户 2026-10-28 拍定）
 *
 *   · 这一轮**没改代码** → 直接放行，零开销（旧插件 40% 的浪费在这里归零）
 *   · 这一轮**改了代码** → `agent.steer(一条提醒)`，**由主模型决定要不要审**
 *     （插件不派发、不持有子代理；这是 README:3-5 的契约，2026-11-12 恢复）
 *
 * ## 送达通道：`agent.steer`，不是 `additionalContexts`
 *
 * `agent/turn-stopping` 的调用点（`packages/core/agent-loop/src/agent.ts:317`）：
 *
 *     if (turnEnds && this.inbox.nextStep.length === 0) {
 *       await this.dispatch.serial('agent/turn-stopping', { turn, signal })
 *     }
 *     if (turnEnds && this.inbox.nextStep.length === 0) break
 *
 * **在这个钩子里往 inbox 塞一条消息，`break` 就不执行，这一轮多跑一个 step**，
 * 主模型下一轮立刻看到结论。入口是 `Agent.steer(message: UserMessage): void`
 * （`packages/core/agent/src/runtime-types.ts:231`），DSH 自己的测试里就有这个用法
 * （`packages/core/agent-loop/tests/loop.spec.ts:1085`）。
 *
 * ⚠️ **正因为 steer 能让本轮多跑一个 step，必须防止自循环**：那个新 step 若又改了文件，
 * 下一次 turn-stopping 会再起审查、再 steer，reviewer 只要坚持 fail 就无限转，
 * 用户看到的是"这一轮永远不结束"。所以有 `maxReviewsPerTurn`（默认 2）。
 */

'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

const PLUGIN = 'dsh-review-on-turn'

// ── 本轮留意：常犯错误（MISTAKES.md）+ 系统经验（meta_experience）────────────
//
// 用户要求：自动审查的消息注入与「系统经验 + 模型常犯错误」联动、可刷新、所有
// agent 与主模型都注入。
//   · 常犯错误：由 `mistakesPath` 指定的台账（默认见 defaultMistakesPath；append-only，最新在末尾）
//     取最近 N 条，每条 1 行摘要；整段 ≤ MISTAKES_MAX_BYTES 字节。
//   · 系统经验：`<metaExperienceRoot>/_index.json` 里 tags 含 `meta_experience` 的节点，
//     按 created_at/mtime 取最近 N 条，读节点 md 取摘要；整段 ≤ EXPERIENCE_MAX_BYTES。
//   · 两段放在同一个「本轮留意」块下，用同一个 N 与显式标签。
//
// ⚠️ 缓存口径（可刷新 + 不每轮 parse 大索引）：
//   · `_index.json` 实测 5.6–9.7MB：只缓存「meta_experience 节点元数据」，每次注入先
//     stat 文件；mtimeMs/size/ctimeMs 任一变化 → **立即**重新读+parse（改文件后下次
//     注入就变）；身份相同且未过 TTL（默认 60s，可用 `metaExperienceTtlMs` 调小）→
//     直接复用；身份相同但 TTL 已过 → 重读一次。键里带 root，两个库同 mtime+size
//     也不会串（独立审查 A5）。节点 md 正文每次从取出的 N 个文件读（N 很小），保证
//     正文修改无需等索引刷新。
//   · `MISTAKES.md` 1.4MB+：同样按 mtime/size 失效 + TTL 缓存；大于 tail 阈值时只读
//     文件末尾 MISTAKES_TAIL_BYTES（append-only，最近条目在末尾），条目不够再回退全文。
//   · 读不到 / parse 失败：不抛错、不影响「审查待办」主消息；MISTAKES 读不到就省略
//     常犯错误段，_index 读不到就省略经验段/只保留可查条数。
const META_EXPERIENCE_RE = /\bmeta_experience\b/
const META_EXPERIENCE_TTL_MS = 60 * 1000
const MISTAKES_TTL_MS = 60 * 1000
const ATTENTION_LIMIT = 5
const MISTAKES_MAX_BYTES = 800
const EXPERIENCE_MAX_BYTES = 800
const ATTENTION_ITEM_MAX_BYTES = 220
const MISTAKES_TAIL_BYTES = 256 * 1024
let _meCache = { key: '', mtimeMs: -1, ctimeMs: -1, size: -1, at: 0, nodes: [], count: -1 }
let _mistakesCache = { key: '', mtimeMs: -1, ctimeMs: -1, size: -1, at: 0, entries: [] }

function _safeStat(file) {
  try {
    const st = fs.statSync(file)
    if (!st.isFile()) return null
    return { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size }
  } catch {
    return null
  }
}

function _cfgNumber(cfg, name, dflt) {
  const raw = cfg && cfg[name]
  if (raw === undefined || raw === null || raw === '') return dflt
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : dflt
}

function _cfgPositiveInt(cfg, name, dflt) {
  const raw = cfg && cfg[name]
  if (raw === undefined || raw === null || raw === '') return dflt
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : dflt
}

/** 按 UTF-8 字节硬上限截断字符串（不切坏多字节码点）；超限加 '…'。 */
function _clipUtf8(text, maxBytes) {
  const s = String(text == null ? '' : text)
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s
  const suffix = '…'
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'))
  let lo = 0
  let hi = s.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (Buffer.byteLength(s.slice(0, mid), 'utf8') <= budget) lo = mid
    else hi = mid - 1
  }
  let end = lo
  if (end > 0 && /[\uD800-\uDBFF]/.test(s[end - 1])) end -= 1
  return s.slice(0, end).trimEnd() + suffix
}

function _readTailText(file, size) {
  const n = Math.min(MISTAKES_TAIL_BYTES, size)
  const pos = Math.max(0, size - n)
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(n)
    fs.readSync(fd, buf, 0, n, pos)
    let text = buf.toString('utf8')
    if (pos > 0) {
      const nl = text.indexOf('\n')
      text = nl >= 0 ? text.slice(nl + 1) : ''
    }
    return text
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* ignore */ }
    }
  }
}

function _cleanOneLine(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim()
}

function _parseMistakeEntries(text) {
  const lines = String(text || '').split(/\r?\n/)
  const entries = []
  let cur = null
  for (const line of lines) {
    const m = /^#{2,3}\s+(.+?)\s*$/.exec(line)
    if (m) {
      if (cur) entries.push(cur)
      cur = { title: _cleanOneLine(m[1]), lines: [] }
      continue
    }
    if (/^#{1}\s+/.test(line)) {
      if (cur) entries.push(cur)
      cur = null
      continue
    }
    if (cur) cur.lines.push(line)
  }
  if (cur) entries.push(cur)
  return entries.map((e) => {
    let body = ''
    for (const raw of e.lines) {
      const line = raw.trim()
      if (!line || line === '---') continue
      let s = line.replace(/^[-*]\s+/, '')
      s = s.replace(/^\*\*[^*]{1,24}\*\*\s*[:：]?\s*/, '')
      s = s.replace(/\*\*/g, '')
      body = _cleanOneLine(s)
      if (body) break
    }
    return { title: e.title, body }
  })
}

function _mistakeDate(title) {
  const m = /M-(\d{8})/.exec(title) || /(\d{4})-(\d{2})-(\d{2})/.exec(title)
  if (!m) return 0
  const digits = m.length === 2 ? m[1] : m[1] + m[2] + m[3]
  return Number(digits) || 0
}

function summarizeMistakes(cfg, limit) {
  const n = limit || ATTENTION_LIMIT
  const ttl = _cfgNumber(cfg, 'mistakesTtlMs', MISTAKES_TTL_MS)
  const file = defaultMistakesPath(cfg)
  const st = _safeStat(file)
  if (!st) return { ok: false, path: file, entries: [], text: '' }
  const now = Date.now()
  const key = String(file)
  let entries = null
  const cacheOk = _mistakesCache.key === key
    && _mistakesCache.mtimeMs === st.mtimeMs
    && _mistakesCache.ctimeMs === st.ctimeMs
    && _mistakesCache.size === st.size
    && (ttl > 0 && now - _mistakesCache.at < ttl)
  if (cacheOk) {
    entries = _mistakesCache.entries
  } else {
    try {
      let text = st.size > MISTAKES_TAIL_BYTES
        ? _readTailText(file, st.size)
        : fs.readFileSync(file, 'utf8')
      entries = _parseMistakeEntries(text)
      if (entries.length < n && st.size > MISTAKES_TAIL_BYTES) {
        entries = _parseMistakeEntries(fs.readFileSync(file, 'utf8'))
      }
      _mistakesCache = { key, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, at: now, entries }
    } catch {
      return { ok: false, path: file, entries: [], text: '' }
    }
  }
  // 最近 N 条：ledger 是 append-only，最新在末尾；有 M-YYYYMMDD 日期的按日期优先，
  // 同日期/无日期按文件顺序（索引越大越新）。输出倒序（最新在前）。
  const indexed = entries.map((e, i) => ({ e, i, d: _mistakeDate(e.title) }))
  const anyDate = indexed.some((x) => x.d > 0)
  indexed.sort((a, b) => (anyDate ? (b.d - a.d) : 0) || (b.i - a.i))
  const picked = indexed.slice(0, n)
  // 每条预算按「整段字节上限 / 条数」分配，保证最近 N 条都出现（不是被整段截断吃掉尾部）
  const perItem = Math.max(32, Math.min(ATTENTION_ITEM_MAX_BYTES,
    Math.floor((MISTAKES_MAX_BYTES - 2 * picked.length - Math.max(0, picked.length - 1))
      / Math.max(1, picked.length))))
  const lines = picked.map((x) => '- ' + _clipUtf8(
    x.e.title + (x.e.body ? '：' + x.e.body : ''), perItem))
  let out = lines.join('\n')
  if (Buffer.byteLength(out, 'utf8') > MISTAKES_MAX_BYTES) {
    out = _clipUtf8(out, MISTAKES_MAX_BYTES)
  }
  return { ok: true, path: file, entries: picked.map((x) => x.e), text: out }
}

function defaultMistakesPath(cfg) {
  if (cfg && typeof cfg.mistakesPath === 'string' && cfg.mistakesPath.trim()) {
    return cfg.mistakesPath.trim()
  }
  const base = (cfg && typeof cfg.projectDir === 'string' && cfg.projectDir.trim())
    ? cfg.projectDir.trim()
    : path.resolve(__dirname, '..', '..')
  return path.join(base, 'packages', 'dsh-mistake-ledger', 'MISTAKES.md')
}

function loadMetaExperienceNodes(root, ttlMs) {
  if (!root) return { count: -1, nodes: [] }
  const file = path.join(root, '_index.json')
  const st = _safeStat(file)
  if (!st) return { count: -1, nodes: [] }
  const ttl = _cfgNumber({ metaExperienceTtlMs: ttlMs }, 'metaExperienceTtlMs', META_EXPERIENCE_TTL_MS)
  const now = Date.now()
  const key = String(root)
  if (_meCache.key === key
      && _meCache.mtimeMs === st.mtimeMs
      && _meCache.ctimeMs === st.ctimeMs
      && _meCache.size === st.size
      && ttl > 0 && now - _meCache.at < ttl) {
    return { count: _meCache.count, nodes: _meCache.nodes }
  }
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    const raw = (j && j.nodes) || {}
    const nodes = []
    for (const id of Object.keys(raw)) {
      const node = raw[id] || {}
      const tags = Array.isArray(node.tags) ? node.tags : []
      if (!tags.some((t) => META_EXPERIENCE_RE.test(String(t)))) continue
      nodes.push({
        id,
        path: typeof node.path === 'string' ? node.path : '',
        created_at: Number(node.created_at),
        tags: tags.map(String),
      })
    }
    _meCache = { key, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, at: now, nodes, count: nodes.length }
    return { count: nodes.length, nodes }
  } catch {
    return { count: -1, nodes: [] }
  }
}

/** 在给定根目录里数 `tags` 含 `meta_experience` 的节点。读不到返回 -1。 */
function countMetaExperience(root) {
  return loadMetaExperienceNodes(root, META_EXPERIENCE_TTL_MS).count
}

function _stripFrontmatter(text) {
  const s = String(text || '')
  if (!s.startsWith('---')) return s
  const end = s.indexOf('\n---', 3)
  if (end === -1) return s
  const nl = s.indexOf('\n', end + 4)
  return nl === -1 ? '' : s.slice(nl + 1)
}

function _nodeSummaryBody(text) {
  const body = _stripFrontmatter(text)
  const lines = []
  for (const raw of body.split(/\r?\n/)) {
    let line = raw.trim()
    if (!line || line === '---') continue
    line = line.replace(/^#{1,6}\s+/, '')
    line = _cleanOneLine(line)
    if (line) lines.push(line)
    if (lines.length >= 2) break
  }
  return lines.length ? { title: lines[0], body: lines.slice(1).join('；') } : { title: '', body: '' }
}

function summarizeMetaExperience(cfg, limit) {
  const n = limit || ATTENTION_LIMIT
  const root = cfg && typeof cfg.metaExperienceRoot === 'string' ? cfg.metaExperienceRoot.trim() : ''
  if (!root) return { ok: false, count: -1, entries: [], text: '' }
  const ttl = _cfgNumber(cfg, 'metaExperienceTtlMs', META_EXPERIENCE_TTL_MS)
  const loaded = loadMetaExperienceNodes(root, ttl)
  if (loaded.count <= 0) return { ok: loaded.count >= 0, count: loaded.count, entries: [], text: '' }
  const ranked = loaded.nodes.map((node) => {
    let mtime = 0
    let text = ''
    if (node.path) {
      const file = path.join(root, node.path)
      const st = _safeStat(file)
      if (st) mtime = st.mtimeMs / 1000
      try { text = fs.readFileSync(file, 'utf8') } catch { text = '' }
    }
    const created = Number.isFinite(node.created_at) && node.created_at > 0 ? node.created_at : 0
    // 最近排序：有 sort 字段 created_at 用它（稳定）；没有才回退文件 mtime
    const when = created > 0 ? created : mtime
    const parsed = text ? _nodeSummaryBody(text) : { title: '', body: '' }
    const fallback = node.id + (node.tags.length ? '（' + node.tags.join('/') + '）' : '')
    return {
      title: parsed.title || fallback,
      body: parsed.title ? parsed.body : '',
      when,
      id: node.id,
    }
  })
  ranked.sort((a, b) => (b.when - a.when) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const picked = ranked.slice(0, n)
  const perItem = Math.max(32, Math.min(ATTENTION_ITEM_MAX_BYTES,
    Math.floor((EXPERIENCE_MAX_BYTES - 2 * picked.length - Math.max(0, picked.length - 1))
      / Math.max(1, picked.length))))
  const lines = picked.map((e) => '- ' + _clipUtf8(
    e.title + (e.body ? '：' + e.body : ''), perItem))
  let out = lines.join('\n')
  if (Buffer.byteLength(out, 'utf8') > EXPERIENCE_MAX_BYTES) {
    out = _clipUtf8(out, EXPERIENCE_MAX_BYTES)
  }
  return { ok: true, count: loaded.count, entries: picked, text: out }
}

function resetAttentionCaches() {
  _meCache = { key: '', mtimeMs: -1, ctimeMs: -1, size: -1, at: 0, nodes: [], count: -1 }
  _mistakesCache = { key: '', mtimeMs: -1, ctimeMs: -1, size: -1, at: 0, entries: [] }
}

/**
 * 「本轮留意」：把系统经验（meta_experience 最近 N 条）与模型常犯错误
 * （MISTAKES.md 最近 N 条）的摘要放进同一块；每次注入前按 mtime/size/TTL 刷新。
 * `cfg.metaExperienceRoot` 是灵枢库根；`cfg.projectDir`/`cfg.mistakesPath` 定 MISTAKES 路径。
 * 读不到时省略对应段；两段都没有才返回空串（宁可不提，也不写"0 条"误导模型）。
 */
function metaExperienceHint(cfg) {
  const limit = _cfgPositiveInt(cfg, 'attentionLimit', ATTENTION_LIMIT)
  const mistakes = summarizeMistakes(cfg, limit)
  const experience = summarizeMetaExperience(cfg, limit)
  const lines = []
  if (mistakes.entries.length || experience.entries.length) {
    lines.push('**本轮留意**（自动刷新；各取最近 ' + limit + ' 条）：')
  }
  if (mistakes.entries.length) {
    lines.push('**常犯错误**（MISTAKES.md 最近 ' + mistakes.entries.length + ' 条，先对照着避免）：')
    lines.push(mistakes.text)
  }
  if (experience.entries.length) {
    lines.push('**系统经验**（meta_experience 最近 ' + experience.entries.length + ' 条）：')
    lines.push(experience.text)
  }
  if (experience.count > 0) {
    lines.push('**可查的元经验**：`' + String(experience.count) + '` 条（新写入会在下次注入刷新）。'
      + '用 `cg(op=read, query="<你此刻在做什么>", layer="knowledge")` 去查——'
      + '它们讲的是「如何思考 / 思考什么 / 为什么」，**不是具体案例**。'
      + '**每条都标了证据范围**（跨产物 or 同一产物内部），超出范围的别当一般规则用。')
  }
  return lines.join('\n')
}

/**
 * 默认的 subagent **provider** 名。
 *
 * ⚠️ **2026-11-12 起无运行时消费者** —— 派发块已随「只提醒」契约删除，
 * 这个常量现在只被 `verify.cjs` 的假宿主和旧配置兼容性引用，改它不会有任何效果。
 * 之所以还留着并继续导出：`cordis.patch.yml` 里可能仍写着 `provider: 'spawn'`，
 * 删掉导出会让老配置在加载时炸；且它是下面这条历史教训的载体。
 *
 * 历史教训（别删）：`subagents.start(name, request)` 的第一个参数是 **provider 名**，
 * 不是插件名。`expectProvider()` 对未注册名直接抛 `NO_PROVIDER`。
 * 第一版传的是 `PLUGIN`，于是**每次审查都在 start 就 throw**，被 catch 折成
 * `verdict:'error'`，插件永远不会真正审查任何代码 —— 而当时的测试用 stub
 * 接受任意名字，**128 条全绿**，是彻底的假绿。外部依赖的名字必须由宿主契约钉住。
 */
const DEFAULT_PROVIDER = 'spawn'

/**
 * ⚠️ **本插件必须只注册一次** —— profile 里不要写两条。
 *
 * 曾经这里有一个 `appliedContexts` WeakSet 做"已被 apply 过就跳过"的去重。
 * 它是无效的，两次都试错：
 *   · 建在 `apply()` 内部 → 每次 apply 都是新空集，`has()` 恒 false；
 *   · 提到模块级也一样 → cordis 每次 `ctx.plugin()` 都 `new Fiber`，
 *     `fiber.ts:236` 做 `parent.extend(...)`，而 `context.ts:99` 的 `extend()`
 *     是 `Object.create(...)` —— **传入 apply 的永远是新对象**，WeakSet 永不命中。
 *
 * 结论：cordis 不提供跨 fiber 的去重手段，这件事该由配置保证，不是运行时猜。
 * 删掉卫兵比留着好 —— 一个永远为假的判断会让人以为"重复注册已被处理"。
 * （也不要改成 `let registeredCtx` + `ctx.effect` 复位：只删掉两条 profile 里的
 *   其中一条时，那个写法会让插件彻底死掉，比重复提醒难查得多。）
 */

/** 一轮最多审几次。超过就只送达"已达上限"，不再 steer 出新的 step（防自循环）。 */
const DEFAULT_MAX_REVIEWS_PER_TURN = 2

/**
 * 带文件参数、改了文件能直接知道的工具。
 *
 * ⚠️ 漏写一个名字 = 那个工具改的代码**完全不会被审**，而且没有任何报错
 * （集合判断而已）。所以宁可多列：列了本机没有的名字完全无害，走不到。
 */
const MUTATING_TOOLS = new Set([
  'write', 'edit', 'apply_patch', 'multi_edit', 'multiedit', 'str_replace', 'notebook_edit',
])

/**
 * shell / 代码执行类工具：同样能改文件，但没有文件参数。
 *
 * 这里**只记录"有写操作嫌疑"**，交给 turn 结束时再去工作区问 git
 * "这一轮到底哪些文件变了"。刻意不在 post-execute 里做 diff：那是同步热路径，
 * 每条命令多等一次 `git status`（实测约 177ms）用户能感知到卡顿。
 */
const SHELL_TOOLS = new Set(['pwsh', 'shell', 'bash', 'run_code', 'code'])

/**
 * **带命令位锚点**的写命令 —— 对**原文**判（不剥字面量）。
 *
 * 为什么这一组不能用剥字面量的文本：剥完 `bash -c "rm -rf dist"` 变成 `bash -c ""`，
 * 整条写命令消失（gate 实测 6/6 漏报）。
 *
 * 每条都带 `m`：`^` 在没有 `m` 时只匹配整串开头，而这里说的"命令位 = 行首"
 * 指的是**每一行的行首** —— shell 工具收多行脚本是常态。gate 第一版漏了 m，
 * 于是 `git status\nrm -rf dist` 里第二行起整类静默漏审。
 */
const SHELL_WRITE_ANCHORED = [
  /(^|[|;&])\s*(tee|dd|truncate)\s+[^\s|;&]+/im,
  /(^|[|;&])\s*patch\s+(-p\d+|--?[A-Za-z-]+|<|\.{1,2}[\\/])/im,
  /(^|[|;&])\s*(rm|mv|cp|mkdir|rmdir|touch|chmod|chown)\s+[^\s|;&]/im,
  /(^|[|;&])\s*(del|erase|rd|ren|rename|copy|move|md|ni|ri|si)\s+[^\s|;&]/im,
]

/**
 * **无命令位锚点**的写命令 —— 必须对着**剥掉字符串字面量之后**的文本判。
 *
 * 为什么必须剥：这一组里的词会出现在只读排查的**搜索词**里：
 * `Select-String -Path x.js -Pattern 'Set-Content'`、`rg "Remove-Item" packages/`。
 * 那正是本功能最讽刺的一类误报 —— "审计 shell 写操作"这个动作本身被判成写操作，
 * 而每次误报都要起一个拥有全部工具的完整子审查者。
 *
 * gate 实测：不剥的话 `Select-String -Pattern 'Remove-Item'`、
 * `Get-Content a.md | Select-String patch` 全部命中。
 *
 * ⚠️ **已知限制（不假装解决）**：剥字面量只处理**引号里**的词。
 * 写动词作为**裸参数**时仍会命中 —— `grep -rn Set-Content packages/`、
 * `rg -n Remove-Item src/` 都判成写操作（gate 那版也修不掉）。
 * 代价是多审一次（reviewer 会回 `no_code`），**不会漏审**；
 * 彻底解决需要"grep/rg 的下一个裸参数是搜索模式"这层命令语义解析，
 * 超出正则能可靠覆盖的范围。`verify.cjs` 里把它写成"已知限制"断言。
 */
const SHELL_WRITE_PATTERNS = [
  /\bgit\s+(checkout|restore|reset|stash\s+(pop|apply)|apply|am|merge|pull|rebase|revert|cherry-pick|switch|clean|rm|mv|submodule\s+update)\b/i,
  /\bsed\s+-i\b/i,
  /\b(Set-Content|Add-Content|Out-File|Clear-Content|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item|Set-ItemProperty)\b/i,
  /\b(writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|writeSync|unlinkSync|unlink|renameSync|mkdirSync|rmSync|rmdirSync)\s*\(/i,
  /\b(os\.remove|os\.unlink|os\.rmdir|shutil\.rmtree|shutil\.move|shutil\.copy)\s*\(/i,
  /\b(npm|pnpm|yarn|bun)\s+(install|add|remove|uninstall|ci|upgrade|update)\b/i,
]

/**
 * Python 的 `open(path, 'w')` —— **单独一条，对原文匹配**。
 *
 * 不能进 `SHELL_WRITE_PATTERNS`：那张表统一在剥掉字面量之后的文本上匹配，
 * 而这里的写模式 `'w'` 本身就是字面量，剥完就成了 `open('', '')`，永远匹配不上
 * —— 两条修复会互相抵消（gate 的压力测试抓到过）。
 *
 * 回溯防护：`[^)\n]{0,200}?` 有长度上界；不能写成 `[^)]*`（没有闭括号时
 * 每个起点都会扫到串尾，实测 200KB 未闭合输入要 13.9 秒）。
 */
const SHELL_OPEN_WRITE = /\bopen\s*\(\s*[^)\n]{0,200}?['"](w|wb|a|ab|x|xb)['"]/i

/** 嵌套解释器的 head（`bash -c` / `pwsh -Command` / `python -c` …），取引号载荷递归再判。 */
const SHELL_NESTED_HEAD = /(?:^|[\s;&|])(?:bash|sh|zsh|pwsh|powershell|cmd|node|deno|bun|python|python3)(?:\s+-{1,2}[A-Za-z][A-Za-z-]*)*\s+(?:-c|-Command|\/c|-e|--eval|-exec)\s+/gi

/** `eval(...)` 的载荷同样要递归。 */
const SHELL_EVAL_HEAD = /\beval\s+/gi

/**
 * 不送审的文件后缀 —— 纯数据、纯文档、二进制。
 *
 * ⚠️ `.lock` 在排除名单里，所以 `CONFIG_NAME_HINT` **不能含 `lock`**：
 * 那个正则是按**整名**测的，而任何 `*.lock` 文件名本身就含 "lock"，
 * 于是这条排除会被自己的关键字规则完全抵消（gate 的自带用例
 * `✗ lock 期望 false，实际 true` 就是这么红的）。
 * lockfile 作为契约已经在 `REVIEWABLE_ALWAYS` 里逐个列出，不靠关键字捞。
 */
const UNREVIEWABLE_EXTENSIONS = new Set([
  '.md', '.markdown', '.mdx', '.txt', '.rst', '.adoc', '.org', '.tex',
  '.json', '.jsonl', '.ndjson', '.zstd', '.gz', '.zip', '.tar', '.7z',
  '.csv', '.tsv', '.parquet', '.pkl', '.pickle', '.npy', '.npz',
  '.log', '.bak', '.tmp', '.swp', '.lock',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.svg',
  '.pdf', '.mp3', '.mp4', '.wav', '.webm', '.woff', '.woff2', '.ttf',
  '.pt', '.pth', '.bin', '.onnx', '.safetensors', '.ckpt', '.h5',
  '.exe', '.dll', '.so', '.dylib', '.node', '.wasm',
])

/**
 * 永远送审的**文件名**（不是后缀）—— 优先级高于 `UNREVIEWABLE_EXTENSIONS`。
 *
 * 存在的唯一理由：这些文件的后缀落在排除名单里，但它们是**契约**。
 * 改错的后果比改坏一个函数更难查（不报错、只在远处以奇怪的方式显形）。
 *
 * ⚠️ 这是**闭集**，天然会漏掉同类文件（`jsconfig.json` 与 `tsconfig.json` 同级）。
 * 所以下面还有 `CONFIG_NAME_HINT` 关键字规则兜底 —— 两者互补，不是冗余。
 */
const REVIEWABLE_ALWAYS = new Set([
  'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'yarn.lock',
  'tsconfig.json', 'settings.yaml', 'cordis.patch.yml',
  'agents.md', 'readme.md',
  'cargo.lock', 'cargo.toml', 'poetry.lock', 'pyproject.toml', 'pipfile.lock', 'pipfile',
  'uv.lock', 'go.sum', 'go.mod', 'gemfile.lock', 'gemfile', 'composer.json', 'composer.lock',
  'requirements.txt', 'environment.yml',
])

/**
 * 配置类 `.json` / `.toml` / `.yaml` 的**文件名关键字**。
 *
 * 为什么不能只靠上面那份闭集：配置文件的**文件名是开放的**。
 * `tsconfig.json` 覆盖了，孪生 `jsconfig.json` 没有；`package.json` 覆盖了，
 * `settings.json` / `.eslintrc.json` / `manifest.json` / `openapi.json` 没有。
 *
 * ⚠️ **不含 `lock`**（见 `UNREVIEWABLE_EXTENSIONS` 的注释）。
 */
const CONFIG_NAME_HINT = /(config|settings|tsconfig|jsconfig|eslint|prettier|babel|manifest|openapi)/

/**
 * 路径**片段**白名单：路径里包含这些片段就强制送审，无视扩展名。
 *
 * 用于"文件名不固定但位置固定"的配置（`.agent-presets/<任意>.json`）。
 *
 * ⚠️ 匹配前**必须补前导 `/`**：DSH 的文件工具经常传 **cwd 相对路径**
 * （`.dsh/rules/a.md`），而片段是带前导斜杠的（`/.dsh/rules/`），
 * 不补的话 `includes` 永远为 false，白名单对相对路径**整体失效**。
 */
const REVIEWABLE_PATH_FRAGMENTS = ['/.agent-presets/', '/.dsh/rules/', '/.dsh/profiles/']

/**
 * 生成物/缓存/依赖目录不作为审查对象：它们不是人/模型本次写的源码，
 * 却会被 review-on-turn 的文件分类当作"代码相关对象"（.debug/build-cache 下无扩展名文件等），
 * 把真正需要审的 diff 淹掉（实测 122 项提醒中绝大多数来自 .debug 构建缓存）。
 * 白名单片段（.dsh/rules 等）仅指配置/规则，不受此过滤影响。
 */
const REVIEW_IGNORED_PATH_SEGMENTS = ['/.debug/', '/build-cache/', '/node_modules/', '/.git/', '/.cache/', '/__pycache__/', '/coverage/']

/**
 * 目录条目交出的文案。
 *
 * 两个用途：① `expandDirs` 展开超限时把目录本身交出去；② prompt 里让 reviewer
 * 一眼看出"这是没展开的目录"，而不是被误述成"二进制/超大/读取失败"。
 */
const DIRECTORY_CAPTION = '（这是整个目录，内容未展开，请自行查看）'

/**
 * 判断一个文件路径是否值得送审。
 *
 * @param {string} file 绝对或相对路径。
 * @returns {boolean} `true` = 送审。
 *
 * 失败时一律 `true`：判据自身出错时宁可退回"全都审"，也不要因为一个正则/路径
 * 问题把审查整关闭。多审只花成本，漏审是静默丢失。
 */
function isReviewable(file) {
  try {
    if (typeof file !== 'string' || file === '') return true
    const raw = file
    // 补前导 `/` 再做路径片段匹配（见 REVIEWABLE_PATH_FRAGMENTS 的注释）
    const slashPath = ('/' + raw.replace(/\\/g, '/')).replace(/\/{2,}/g, '/').toLowerCase()
    for (const frag of REVIEWABLE_PATH_FRAGMENTS) {
      if (slashPath.includes(frag)) return true
    }
    if (REVIEW_IGNORED_PATH_SEGMENTS.some(frag => slashPath.includes(frag)) || /\/\.review-[^/]+\//.test(slashPath)) return false
    const parts = raw.split(/[\\/]/)
    const name = (parts[parts.length - 1] || '').toLowerCase()
    if (!name) return true
    if (REVIEWABLE_ALWAYS.has(name)) return true
    if (/^tsconfig(\..+)?\.json$/.test(name)) return true
    const dot = name.lastIndexOf('.')
    if (dot <= 0) return true // 无后缀（Makefile、Dockerfile）→ 审
    const ext = name.slice(dot)
    if ((ext === '.json' || ext === '.toml' || ext === '.yaml' || ext === '.yml')
      && CONFIG_NAME_HINT.test(name)) return true
    return !UNREVIEWABLE_EXTENSIONS.has(ext)
  } catch {
    return true
  }
}

/**
 * 构造合法的 `UserMessage` —— **四个字段缺一不可**。
 *
 * `id` / `role:'user'` / `content: ContentBlock[]` / `source`。
 * 缺 `id` 时宿主**不会立刻报错**（照样写进 durable log），但**下次加载会话**时
 * 校验会抛 `lacks an identified message`，整个会话打不开。
 * 2026-10-28 真机上坏过一个 42MB / 625 轮的会话，根因就是某个注入点漏了 `id`。
 * 所以这里的结构是**照抄**官方 `createUserMessage` 的形状，不自己简化。
 *
 * ⚠️ **还要深冻结**。这不是洁癖：宿主的入站消息契约是"深冻结"
 * （`core/agent-loop/src/inbox.ts` 的 `normalizeInboundSource` 在 `source.kind`
 * 非空时直接返回同一对象、**不**帮忙 freeze；`interception.spec.ts` 明确断言
 * message/content/source 全部 `isFrozen`）。
 * 官方走 `freezeMessage(deepFreeze(structuredClone(...)))`，这里返回裸对象，
 * 功能上不会炸（持久化是 clone），但契约被绕过 —— 而且一旦有人 start 往里写，
 * 冻结与不冻结的表现就是"静默丢弃"和"改掉历史消息"的区别。
 */
function makeUserMessage(text, plugin) {
  // 先深冻结再返回：自建对象，不需要 structuredClone。
  // 注意 `Object.freeze` 是浅的，content 数组与其中每个 block、source 都要单独冻。
  const content = [{ type: 'text', text: String(text) }]
  for (const block of content) Object.freeze(block)
  Object.freeze(content)
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content,
    // ⚠️ 必须是 `'plugin:' + name`，不能是裸 `'plugin'`。
    // `kind` 虽然声明成自由字符串（core/agent-loop/src/inbox.ts:8
    // `readonly source: { readonly kind: string }`），但**会话格式 v4 的 admission
    // 只接受 producer-owned kind**：session-format-v3-to-v4/src/message-sources.ts
    // 明确拒收 `kind === 'plugin'`（以及空串、非字符串），抛
    // `format v4 message requires a producer-owned source kind`，整轮失败。
    // 2026-11-08 曾改回裸 'plugin' 并论证「无必要」——那个论证只看了 inbox 的
    // 类型声明，没看 v4 admission，是 2026-11-09 那次失败的根因。
    source: Object.freeze({ kind: 'plugin:' + plugin, plugin }),
  })
}

/**
 * 从工具参数里取文件路径与改动内容。
 *
 * @returns {{file, before, after, tool, editIndex}|null} `file` 取不到时返回 `null`。
 *
 * 兼容 `file_path | path` 与 `old_string | old_str | oldText` /
 * `new_string | new_str | newText | content | text` —— DSH 不同工具族用不同拼写。
 */
function changeOf(exec) {
  const args = exec && exec.arguments
  if (!args || typeof args !== 'object') return null
  const file = args.file_path || args.path || args.file || args.filename
  if (typeof file !== 'string' || file === '') return null
  const before = args.old_string || args.old_str || args.oldText || args.before
  const after = args.new_string || args.new_str || args.newText || args.content || args.text || args.after
  return {
    file,
    before: typeof before === 'string' ? before : null,
    after: typeof after === 'string' ? after : null,
    tool: (exec && exec.name) || 'unknown',
  }
}

/**
 * 从 agent 上取稳定标识，作为"这一轮改动"和"git 基线"的分组键。
 *
 * 用 `agent.id`（session 级唯一），退化到 `agent.session.id`，再退化到 `'default'`。
 * 不用 cwd：同一目录可能有多个并发会话，混在一起会把别人的改动算进本轮审查。
 */
function agentKey(agent) {
  try {
    if (typeof agent === 'string' && agent) return agent
    const id = agent && agent.id
    if (typeof id === 'string' && id) return id
    const sid = agent && agent.session && agent.session.id
    if (typeof sid === 'string' && sid) return sid
    return 'default'
  } catch {
    return 'default'
  }
}

/**
 * 取工作目录 —— 路径来自 `exec.agent.session.header.cwd`。
 *
 * ⚠️ 这是 DSH 自己取 cwd 的方式（`packages/core/tools/src/ptc.ts:698`），
 * 不要自己猜 `process.cwd()`：那是宿主进程的目录，不是会话的目录。
 */
function workspaceCwd(agent) {
  try {
    const cwd = agent && agent.session && agent.session.header && agent.session.header.cwd
    return typeof cwd === 'string' && cwd ? cwd : ''
  } catch {
    return ''
  }
}

/**
 * 判断某个 cwd 是不是 git 工作树，并取到**仓库根**。
 *
 * ⚠️ 必须用 `toplevel` 而不是 `cwd`：`git status --porcelain` 给出的路径是
 * **仓库根**相对的。会话的 cwd 常常是子目录，用 cwd 拼会得到不存在的加倍路径。
 *
 * `--no-optional-locks` 是 **git 全局选项**，必须放在子命令**之前**；
 * 写在 `status` 后面会报 `unknown option`，而 catch 会把它当成"不是仓库"
 * —— 整个 diff 分支静默失效（gate 踩过，且当时其它用例全绿）。
 */
function repoRootOf(cwd) {
  if (!cwd) return ''
  try {
    const { execFileSync } = require('node:child_process')
    const out = execFileSync('git', ['--no-optional-locks', '-C', cwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    })
    return String(out).trim()
  } catch {
    return ''
  }
}

/**
 * 文件指纹：`mtimeMs:ctimeMs:size`。
 *
 * 用途是**基线对比**（见 `diffBaseline`）。已知边界：时间戳粒度粗的文件系统
 * （网络盘、FAT 1-2 秒粒度）上"同一秒内改成同样大小"的第二次写指纹相同，会漏；
 * 并入 `ctimeMs` 把概率压低。真正的正确做法是 `git hash-object` 每文件确认，
 * 但那与"不进热路径"的设计目标直接冲突 —— 这个残余风险是明知而接受的。
 */
function contentFingerprint(file) {
  try {
    const stat = fs.statSync(file)
    return String(stat.mtimeMs) + ':' + String(stat.ctimeMs) + ':' + String(stat.size)
  } catch {
    return ''
  }
}

/**
 * 每个 `<agentKey>\0<仓库根>` 一份 git 基线：`Map<绝对路径, 指纹>`。
 *
 * ⚠️ 这是交付前被审查者抓到的 high：第一版直接把"工作区当前的脏文件全集"
 * 当成"这一轮改了什么"，于是一个脏仓库里**任何**被判"写嫌疑"的 shell 命令
 * 都会让审查对象变成仓库里所有未提交文件 —— 每轮反复审同一批没变的内容，
 * 正是 40% 浪费的来源。gate 当年就是这么错的，后来加了基线和指纹才修好。
 *
 * 现在：第一次见到这个仓库时把**当前所有脏文件**都收进来（否则首个 shell 调用
 * 就是盲窗，那一调用里用 `python gen.py` / heredoc 写的东西完全不会被审）；
 * 之后每次只报**指纹变了或新出现**的文件，基线随调用滚动。
 *
 * key 必须带**仓库根**而不是 cwd：同一仓库的不同子目录拿到的是同一份 `git status`，
 * 按 cwd 各存一份会让 A 子目录看到的改动在 B 子目录被当成"新出现"再报一次。
 */
const diffBaseline = new Map()

/**
 * 问 git：**自上次调用以来**工作区有哪些文件变了。
 *
 * 这是启发式之外的第二路信号源：它不猜命令语法 —— `sed -i`、`python x.py`、
 * `R=rm; $R -rf`、heredoc、`$(...)` 这些正则抓不到的写法，只要真的动了工作区，
 * git 都知道。
 *
 * @returns {string[]|null} 绝对路径数组；非仓库 / git 不可用 / **自上次以来没变化**
 *          → `null`（调用方据此退回启发式或跳过）。
 */
function gitChangedFiles(toplevel, key) {
  if (!toplevel) return null
  let out
  try {
    const { execFileSync } = require('node:child_process')
    // `--no-optional-locks` 是全局选项，必须在子命令**之前**（理由见 `repoRootOf`）。
    // `-z`：NUL 分隔、不做引号/转义（默认格式把含空格路径写成 `"a b.ts"`）。
    // `--untracked-files=normal`：实测 177ms vs `all` 的 306ms，差别是 normal
    // 把**全新目录**折叠成目录条目 —— 那部分由 `expandDirs` 展开。
    out = execFileSync('git', [
      '--no-optional-locks', '-C', toplevel, 'status', '--porcelain', '-z', '--untracked-files=normal',
    ], {
      encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    // git 在但跑失败（索引锁、权限、超时）：当"拿不到信号"，不当作"没有改动"。
    return null
  }
  // `-z` 的条目格式：`XY <path>`，条目之间是 NUL。
  // ⚠️ 重命名/复制（状态位 R / C）是**两个** NUL 字段：`R  <new>\0<old>\0`。
  // 不跳过紧跟其后的旧路径字段，就会把它砍掉前 3 个字符拼成不存在的伪路径。
  const fields = out.split('\0')
  const dirty = []
  for (let i = 0; i < fields.length; i += 1) {
    const entry = fields[i]
    if (entry.length < 4) continue
    const status = entry.slice(0, 2)
    const raw = entry.slice(3)
    if (raw) dirty.push(path.resolve(toplevel, raw))
    if (status.startsWith('R') || status.startsWith('C')) i += 1
  }

  const baseKey = String(key || '') + '\u0000' + toplevel
  const base = diffBaseline.get(baseKey)
  const fresh = new Map()
  const changed = []
  for (const file of dirty) {
    const fp = contentFingerprint(file)
    fresh.set(file, fp)
    if (!base) {
      // 首次见到这个仓库：**不能整窗跳过**（那会让每个仓库的第一个 shell 调用
      // 变成盲窗）。宁可第一次多报，也不留一段完全没人看的窗口。
      changed.push(file)
      continue
    }
    if (base.get(file) !== fp) changed.push(file)
  }
  diffBaseline.set(baseKey, fresh)
  return changed.length > 0 ? changed : null
}

/** 剥掉字符串字面量（定界符保留成空串，让"命令位"的相对位置仍然可读）。 */
function stripLiterals(text) {
  return text
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
}

/**
 * 取出文本里**所有**嵌套解释器的引号载荷。
 *
 * ⚠️ 必须是"所有"，不是"第一个"：`bash -c "echo hi" && bash -c "rm -rf dist"`
 * 这种链里写命令在**第二段**，只判第一处就整条漏掉。
 *
 * @returns {string[]} 载荷数组（已还原 `\"` / `\'` 转义）。未闭合的引号段被跳过。
 */
function nestedPayloads(text) {
  const payloads = []
  const collect = (headRe) => {
    headRe.lastIndex = 0
    let head
    while ((head = headRe.exec(text)) !== null) {
      const open = head.index + head[0].length
      const quote = text[open]
      if (quote !== '"' && quote !== "'") continue
      let i = open + 1
      while (i < text.length) {
        const ch = text[i]
        if (ch === '\\') { i += 2; continue }
        if (ch === quote) break
        i += 1
      }
      if (i >= text.length) continue
      payloads.push(text.slice(open + 1, i).replace(/\\(["'\\])/g, '$1'))
      headRe.lastIndex = i + 1
    }
  }
  collect(SHELL_NESTED_HEAD)
  collect(SHELL_EVAL_HEAD)
  return payloads
}

/**
 * 一段命令文本看起来会不会写文件。
 *
 * 四路并联，任一路命中就算：
 *   1. **带命令位锚点**的模式 → 对**原文**判（剥字面量会丢掉 `bash -c "rm …"`）；
 *   2. **无锚点**的模式 → 对**剥掉字面量**的文本判（否则只读排查全被误判）；
 *   3. **嵌套解释器载荷** → 取出引号里的内容**逐个**递归再判；
 *   4. **Python `open(..., 'w')`** → 对原文单独判（`'w'` 本身是字面量）。
 *
 * @param {string} text 命令原文。
 * @param {number} depth 递归深度（上限 3，防止构造出的深层嵌套打爆栈）。
 * @returns {boolean}
 */
function looksLikeShellWrite(text, depth) {
  try {
    const d = typeof depth === 'number' ? depth : 0
    const raw = String(text || '')
    if (!raw) return false
    if (SHELL_OPEN_WRITE.test(raw)) return true
    if (SHELL_WRITE_ANCHORED.some((re) => re.test(raw))) return true
    const stripped = stripLiterals(raw)
    if (SHELL_WRITE_PATTERNS.some((re) => re.test(stripped))) return true
    if (d >= 3) return false
    for (const payload of nestedPayloads(raw)) {
      if (looksLikeShellWrite(payload, d + 1)) return true
    }
    return false
  } catch {
    // 判据自身出错时**按"是写操作"处理**：多审只花成本，漏审是静默丢失。
    return true
  }
}

/**
 * 把一个"新出现的目录"展开成里面的文件。
 *
 * 为什么需要：`--untracked-files=normal` 把全新目录折叠成一条 `dir/`，
 * 不展开的话"新建一整个包"只算一个路径，审查者拿不到任何具体文件。
 *
 * ⚠️ 条数上限必须**在循环体里**复查（每个 child 之前），不能只在 `walk()` 入口判：
 * 单个扁平大目录（未跟踪的 `node_modules/`）会一次把几万个文件全 push 进 out，
 * limit 形同虚设，而 turn-stopping 是 await 的收尾路径 —— 卡住就是"这一轮不结束"。
 *
 * @param {string[]} entries 待展开的路径。
 * @param {number} maxDepth 递归深度上限。
 * @param {number} limit 条数上限。
 * @returns {{files: string[], skipped: number}} `skipped` 是"因上限没能展开的目录数"。
 */
function expandDirs(entries, maxDepth, limit) {
  const out = []
  let skipped = 0
  const walk = (dir, depth) => {
    let children = []
    try {
      children = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      out.push(dir) // 读不出来也要留一条，不能凭空消失
      return
    }
    for (const child of children) {
      if (out.length >= limit) {
        // 到上限：把**这个目录**作为一条交出去，让审查者知道那里还有内容。
        out.push(dir)
        skipped += 1
        return
      }
      const childPath = path.join(dir, child.name)
      if (child.isFile()) {
        out.push(childPath)
      } else if (child.isDirectory()) {
        if (depth + 1 >= maxDepth) {
          out.push(childPath)
          skipped += 1
        } else {
          walk(childPath, depth + 1)
        }
      }
    }
  }
  for (const entry of entries) {
    let isDir = false
    try {
      isDir = fs.statSync(entry).isDirectory()
    } catch {
      isDir = false
    }
    if (!isDir) {
      // 上限对**平铺路径**同样生效：500 个已存在文件条目不能原样全收。
      // 第一版只在 walk() 的目录分支里判 limit，于是 flat 入口完全没有约束。
      if (out.length >= limit) {
        skipped += 1
        continue
      }
      out.push(entry)
      continue
    }
    const before = out.length
    walk(entry, 0)
    if (out.length === before) out.push(entry) // 空目录也留一条
  }
  return { files: out, skipped }
}

/**
 * 读文件当前内容，给审查者看"改成了什么样"。
 *
 * ⚠️ **提醒模式下没有任何运行时调用者**。插件不再组装审查 prompt，
 * 所以这个函数（以及 `DIRECTORY_CAPTION`、`renderChange`、`reviewPrompt`）
 * 只剩 `module.exports` 在续命，供 `verify.cjs` 的纯函数测试覆盖。
 *
 * 留着它的理由：这些是"如果把审查交回插件"时会立刻用到的配套件，
 * 删掉要连带删掉三十多条断言，而它们本身是对的。
 * **但不要在它身上加功能** —— 谁想重新引入"插件自己读文件"，得先回答
 * 为什么又要 `turn-stopping` 里做同步 IO（那正是被删掉的那条路）。
 *
 * 目录返回 `{ after: DIRECTORY_CAPTION, size: 0 }` —— 让 reviewer 一眼看出
 * "这是没展开的目录"，而不是被误述成"二进制、超大或读取失败"。
 *
 * 读不到（二进制 / 权限 / 超大）时退回 `null`：编一个假内容比留空更糟。
 */
function readFileTail(file, capBytes) {
  try {
    const stat = fs.statSync(file)
    if (stat.isDirectory()) return { after: DIRECTORY_CAPTION, size: 0 }
    if (!stat.isFile()) return { after: null, size: 0 }
    if (stat.size > capBytes) return { after: null, size: stat.size }
    return { after: fs.readFileSync(file, 'utf8'), size: stat.size }
  } catch {
    return { after: null, size: 0 }
  }
}

/**
 * 组装审查用的 prompt。
 *
 * 设计取向：**只给事实，不给结论**。把"这一轮改了哪些文件、每个文件改成了什么样"
 * 摆出来，让 reviewer 自己判断，而不是在 prompt 里暗示"这看起来有问题"。
 * 后者会让 reviewer 变成橡皮图章。
 *
 * 三种条目形态要显式区分（`renderChange` 的注释里有原因）：
 *   · 文件改动（有 before/after 片段）
 *   · 目录条目（没展开）
 *   · shell 命令（没有文件路径，命令本身就是审查对象）
 */
function reviewPrompt(changes, workspace, totalCount) {
  const total = typeof totalCount === 'number' && totalCount > 0 ? totalCount : changes.length
  const omitted = Math.max(0, total - changes.length)
  const lines = []
  lines.push('你是独立代码审查者。下面是**一轮对话结束后**收集到的改动。')
  lines.push('请判断这些改动里有没有真实缺陷，并给出结论。')
  lines.push('')
  // ⚠️ **必须显式禁止它去"做完整审查"**。
  //
  // 真机上出现过：prompt 里只说"判断有没有缺陷"，子代理就自己去读整份源码、
  // 写临时脚本、跑测试复现 —— 那是几分钟的工作，而 `turn-stopping` 是 await 的，
  // 用户在等。结果每次都是 180 秒超时，等于什么都没得到还拖慢每一轮。
  //
  // 本插件的定位是**快速扫一遍**（发现明显缺陷），不是替代人工/正式审查。
  // 所以这里把它限制成"只看给的内容"，并明确它没有额外时间。
  lines.push('## 硬性约束（重要）')
  lines.push('你有一份**不算宽裕但够用**的时间预算（约 5 分钟）。因此：')
  // ⚠️ **改成允许读文件**（2026-11-08 用户要求）。
  //
  // 旧版写「不要读取任何文件、不要运行任何命令」，理由是 turn-stopping 是 await 的、
  // 审查跑多久用户就等多久。那条理由在**改异步之后不成立了**：
  // 现在审查在本轮结束后后台跑，结果下一轮才注入，不再占用用户的时间。
  //
  // 而旧约束的代价很实际：审查者拿到的是「文件清单 + 改了什么」的转述，
  // **等于让它凭描述审代码** —— 描述里没写的 bug 它永远看不见。
  lines.push('- **可以直接读文件、可以用 grep 看上下文**（这是你判断的依据）')
  lines.push('- 优先看下面给出的 diff；diff 不足以判断时，去读**改动所在的那个函数**全文')
  lines.push('- 需要复现才动手写脚本/跑测试；**不要**为了「做完整审查」把整个仓库读一遍')
  lines.push('- 结论要建立在**你实际看过的代码**上；没看过的部分在 reason 里说清')
  lines.push('')
  lines.push('## 工作区')
  lines.push('`' + (workspace || '(未知)') + '`')
  lines.push('')
  if (omitted > 0) {
    // ⚠️ 截断必须在 **prompt 里**声明，不能只写进日志：
    // 否则 reviewer 会以为"就这些"，给出 pass，而实际有 N 项它根本没见过。
    // 旧 gate 就是被审查者以"静默丢信息"判过 high。
    lines.push('## 改动（共 ' + total + ' 项，本次只列出前 ' + changes.length + ' 项）')
    lines.push('')
    lines.push('**还有 ' + omitted + ' 项因数量上限没有列出** —— 你的结论只覆盖下面这些，')
    lines.push('请在 reason 里说明这一点，不要把"没看出问题"当成整批没问题。')
  } else {
    lines.push('## 改动（共 ' + total + ' 项）')
  }
  for (const c of changes) {
    lines.push('')
    lines.push('### ' + renderChange(c))
  }
  lines.push('')
  lines.push('## 审查要求')
  lines.push('- 边界：空值 / 0 / 负数 / 超限 / off-by-one')
  lines.push('- 失败路径：类型错、字段缺、IO 失败、网络失败、权限拒绝')
  lines.push('- 并发与重复调用')
  lines.push('- 会不会让别处已有的逻辑失效')
  lines.push('- 用户会怎么用错它')
  lines.push('')
  lines.push('## 输出格式（必须严格是这个 JSON，不要别的内容）')
  lines.push('```json')
  lines.push('{"verdict":"pass|fail|no_code","reason":"一句话总结","findings":[{"severity":"high|medium|low","file":"路径","problem":"问题","fix":"怎么修"}]}')
  lines.push('```')
  // ⚠️ 2026-11-11 实测：reviewer 在 reason 里写了 "已派发" 这种**未转义双引号**，
  // 整段 JSON 变成非法，三层容错全部失效 → 结论以 UNPARSED 注入，
  // 等于审查跑了却什么都没说。字符串内的引号必须明确约束。
  lines.push('')
  lines.push('**JSON 字符串内部不要出现未转义的双引号**：需要引用代码或术语时用「」或单引号包起来。')
  lines.push('（理由：`reason` 里出现裸双引号会让整段 JSON 非法，结论会被直接丢弃。）')
  lines.push('')
  lines.push('判定口径：')
  lines.push('- `pass` —— 逐项看过，没有真实问题（**必须真的看过**，不要为了通过而通过）')
  lines.push('- `fail` —— 至少一个 finding 会导致错误行为；findings 必须具体到文件和现象')
  lines.push('- `no_code` —— 这批改动里没有可执行语义（纯文档/数据），没什么可审')
  return lines.join('\n')
}

/**
 * 渲染一条 change 的标题 + 内容。
 *
 * 为什么"多处 edit 分开存"：同一轮对同一文件改两次、分别落在不同区域时，
 * 合并成"最早的 before + 最新的 after"会得到一段**从未存在过**的 diff，
 * 而 reviewer 会把它当合法改动对来判 —— 得出错误结论比不给更糟。
 * 所以每条 edit 独立一条，标题里标 `#k`。
 */
function renderChange(c) {
  const head = '`' + (c.file || '(未知)') + '`'
    + (c.tool ? '（工具：' + c.tool + '）' : '')
    + (c.editIndex ? '（第 ' + c.editIndex + ' 处）' : '')
  const body = []
  if (c.shellCommand) {
    body.push('本轮执行的命令：')
    body.push('```')
    body.push(String(c.shellCommand).slice(0, 4000))
    body.push('```')
  }
  if (c.before !== null && c.before !== undefined) {
    body.push('改动前片段：')
    body.push('```')
    body.push(String(c.before).slice(0, 4000))
    body.push('```')
  }
  if (c.after !== null && c.after !== undefined) {
    body.push(c.after === DIRECTORY_CAPTION ? '内容：' : '改动后 / 当前内容：')
    body.push('```')
    body.push(String(c.after).slice(0, 8000))
    body.push('```')
  } else if (!c.shellCommand) {
    body.push('（内容未读取：二进制、超大或读取失败。请自行查看该文件。）')
  }
  return head + '\n' + body.join('\n')
}

/**
 * 解析 reviewer 的输出。
 *
 * 容错顺序（逐层降级，**不抛**）：
 *   1. 整段 JSON
 *   2. **所有** ```fence 代码块逐个 tryParse
 *   3. 从最后一个 `{` 往前找能 parse 的最长片段（围栏里的 `{` 会把"第一个 `{`
 *      到"最后一个 `}`"这条朴素规则带偏 —— 实测：
 *      ```\nconst x={a:1}\n```\n```json\n{"verdict":"fail"}\n``` → unparsed）
 *
 * 都失败时返回 `{verdict:'unparsed'}`：reviewer 输出不可解析是常态
 * （它可能先解释一段再给 JSON），抛出去会毁掉整个 turn。
 */
function parseVerdict(text) {
  const raw = String(text || '')
  const tryParse = (s) => {
    try {
      const o = JSON.parse(s)
      if (o && typeof o === 'object') return o
    } catch {
      /* 不是合法 JSON，继续尝试下一种 */
    }
    return null
  }

  // 1. 整段
  let obj = tryParse(raw.trim())

  // 2. 所有围栏（必须 matchAll：`match` 只给第一个，而第一个常常是
  //    方案说明里的代码块，真正的结论在第二个围栏里）
  if (!obj) {
    for (const m of raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
      obj = tryParse(m[1].trim())
      if (obj) break
    }
  }

  // 3. 从每个 `{` 起找最长的可解析片段（从后往前，优先取靠后的结论块）
  if (!obj) {
    for (let start = raw.lastIndexOf('{'); start >= 0; start = raw.lastIndexOf('{', start - 1)) {
      for (let end = raw.lastIndexOf('}'); end > start; end = raw.lastIndexOf('}', end - 1)) {
        obj = tryParse(raw.slice(start, end + 1))
        if (obj) break
      }
      if (obj) break
      if (start === 0) break
    }
  }

  // 4. 宽松提取（2026-11-11 实测新增）：reviewer 常在 JSON 字符串里写裸双引号，
  //    例：{"verdict":"no_code","reason":"…delivery:'caller'，"已派发" 也只在…"}
  //    这时前三层全部失败，但 verdict 本身是可辨认的。与其把「审查跑了却没结论」
  //    变成常态，不如给一个带 reason 的结论：verdict 用正则抓，findings 尽力解析。
  if (!obj) {
    const m = raw.match(/"verdict"\s*:\s*"(pass|fail|no_code)"/i)
    if (m) {
      const verdict = m[1].toLowerCase()
      const reason = lenientField(raw, 'reason')
      let findings = []
      const arr = lenientArray(raw, 'findings')
      if (arr) {
        try {
          const parsed = JSON.parse(arr)
          if (Array.isArray(parsed)) findings = parsed.filter((f) => f && typeof f === 'object')
        } catch {
          /* findings 里也有裸引号时只能放弃明细，但 verdict 与 reason 仍然可用 */
        }
      }
      return { verdict, reason: reason.slice(0, 2000), findings }
    }
  }

  // 5. 自然语言兜底（2026-11-11 真机实测）：reviewer 偶尔完全不输出 JSON，
  //    只写一句「本轮无可审内容，结论不变：pass」。前四层都失败，但结论是
  //    明确可读的。只在 verdict 词紧跟判定词（结论/判定/verdict + 冒号）时才算，
  //    避免把解释里的「不是 fail」误判成 fail。
  if (!obj) {
    const natural = raw.match(
      /(?:结论|判定|判决|verdict)\s*(?:不变|仍然是|是)?\s*[：:]\s*[\x60'"\s]*(pass|fail|no_code)\b/i)
    if (natural) {
      return { verdict: natural[1].toLowerCase(), reason: raw.trim().slice(0, 2000), findings: [] }
    }
  }

  if (!obj) return { verdict: 'unparsed', reason: raw.slice(0, 400), findings: [] }
  const verdict = String(obj.verdict || '').trim().toLowerCase()
  const normalized = verdict === 'pass' || verdict === 'fail' || verdict === 'no_code'
    ? verdict
    : 'unparsed'
  return {
    verdict: normalized,
    reason: typeof obj.reason === 'string' ? obj.reason : '',
    findings: Array.isArray(obj.findings) ? obj.findings.filter((f) => f && typeof f === 'object') : [],
  }
}

/**
 * 从一段**非法** JSON 文本里按字段名取字符串值（parseVerdict 第四层兜底专用）。
 *
 * 为什么不能用「找下一个双引号」：值内部本来就有裸引号，那样会在第一个引号处
 * 截断。所以边界改取**下一个已知字段名**，最后再把尾部的 `"} ` 剥掉。
 *
 * @param {string} raw - reviewer 的原始输出
 * @param {string} name - 字段名（reason / verdict 等）
 * @returns {string} 字段值（去掉首尾空白），取不到时为空串
 */
function lenientField(raw, name) {
  const m = new RegExp('"' + name + '"\\s*:\\s*"', 'i').exec(raw)
  if (!m) return ''
  const start = m.index + m[0].length
  const rest = raw.slice(start)
  const nextField = rest.search(/",?\s*"(?:findings|verdict|reason)"\s*:/i)
  const segment = nextField >= 0 ? rest.slice(0, nextField) : rest
  return segment.replace(/"?\s*\}?\s*$/, '').trim()
}

/**
 * 从**非法** JSON 文本里取出 `"name":[...]` 的数组原文（含方括号）。
 *
 * 结束位置用「最后一个 ]」：findings 在约定格式里是最后一个数组字段，
 * 配对计数在含裸引号/嵌套括号的脏文本里反而更容易算错。
 *
 * @param {string} raw - reviewer 的原始输出
 * @param {string} name - 字段名
 * @returns {string|null} 形如 `[...]` 的原文，取不到时为 null
 */
function lenientArray(raw, name) {
  const at = raw.indexOf('"' + name + '"')
  if (at < 0) return null
  const left = raw.indexOf('[', at)
  if (left < 0) return null
  const right = raw.lastIndexOf(']')
  if (right <= left) return null
  return raw.slice(left, right + 1)
}

/**
 * 把结论渲染成注入文本。
 *
 * `fail` 时**必须**带一句"不要说完成了"：这是唯一能让模型停下来看一眼的措辞。
 * 只报"发现了问题"而不说"别交付"，实测会被当成参考信息略过。
 */
function reportText(report) {
  const head = '【审查待办 · 上一轮改动】'
  if (!report) return head + '（无结论）'
  const lines = []
  const verdict = String(report.verdict || 'unknown').toUpperCase()
  lines.push(head + verdict + (report.reason ? ' — ' + report.reason : ''))
  if (report.findings && report.findings.length > 0) {
    lines.push('')
    for (let i = 0; i < report.findings.length; i += 1) {
      const f = report.findings[i]
      lines.push((i + 1) + '. [' + (f.severity || '?') + '] '
        + (f.file ? '`' + f.file + '` — ' : '')
        + String(f.problem || '').slice(0, 600))
      if (f.fix) lines.push('   修法：' + String(f.fix).slice(0, 400))
    }
  }
  if (report.verdict === 'fail') {
    lines.push('')
    lines.push('**上面这些未处理之前，不要声称这项工作已完成。**')
  }
  if (report.verdict === 'no_code') {
    lines.push('')
    lines.push('（这批改动没有可执行语义，不需要处理。）')
  }
  return lines.join('\n')
}

/**
 * 从子代理的返回里抽出文本。
 *
 * ⚠️ 必须放在**模块级**，不能放进 `apply()`：`module.exports.extractText` 在顶层
 * 引用它，而 `apply()` 内部的函数在导入时还不存在 —— 交付前实测会直接
 * `ReferenceError: extractText is not defined`，**整个插件加载失败**。
 * 这类错误 `node --check` 查不出来（语法是合法的），只有真加载一次才暴露。
 *
 * 兼容三种形态：纯字符串、`{ output: ContentBlock[] }`、`{ content: ContentBlock[] }`。
 */
function extractText(value) {
  try {
    if (typeof value === 'string') return value
    if (!value || typeof value !== 'object') return ''
    const blocks = value.output || value.content || value.message || []
    if (typeof blocks === 'string') return blocks
    if (!Array.isArray(blocks)) {
      if (blocks && typeof blocks === 'object' && Array.isArray(blocks.content)) {
        return blocks.content
          .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text)
          .join('\n')
      }
      return ''
    }
    return blocks
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
  } catch {
    return ''
  }
}

/**
 * 给 promise 套一个超时。
 *
 * ⚠️ 超时**必须真的让后续流程继续**，否则 turn 会被 reviewer 永久卡住
 * —— 那比不审查更糟（用户看到的是"DSH 没反应"）。
 * 超时后 reject 一个带 `timeout` 标记的错误，由调用方转成结论送达。
 */
function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      const err = new Error('审查超时（' + ms + 'ms）')
      err.timeout = true
      reject(err)
    }, ms)
    Promise.resolve(promise).then(
      (v) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(e)
      },
    )
  })
}

/**
 * 插件主体。
 *
 * 两个钩子，职责严格分开：
 *   · `tools/post-execute` —— **只记录**，绝不审查、绝不起子代理（热路径）；
 *   · `agent/turn-stopping` —— 结算：判断要不要审、要审就等结论、然后 steer。
 */
function apply(ctx, config) {
  const cfg = config || {}
  const enabled = cfg.enabled !== false
  // ⚠️ 配置口径（2026-11-12 更正，第三次）：
  //
  // `provider` / `reviewTtlMs` 现在**没有运行时消费者**了 —— 它们的唯一用途是
  // 派发侧（选 provider、判卡死），而派发块已随「只提醒」契约一起删除。
  // 保留读取不报错，只是为了让老配置（cordis.patch.yml 里可能还写着）
  // 不至于让插件加载失败；改它不会有任何效果，这一点与「看起来能调、实际
  // 零影响」的 `maxFileBytes` 是同一类，值得在 README 里说清。
  const maxReviewsPerTurn = Number.isInteger(Number(cfg.maxReviewsPerTurn)) && Number(cfg.maxReviewsPerTurn) > 0
    ? Number(cfg.maxReviewsPerTurn)
    : DEFAULT_MAX_REVIEWS_PER_TURN
  // ⚠️ 用 `Number.isInteger` 而不是只判 `> 0`：
  // `maxFiles: 0.5` 会让 `slice(0, 0.5)` 得到 0 条，提醒变成
  // "改动了 1 处"底下挂一个空列表 + "（还有 1 项未列出）"—— 自相矛盾。
  const intCfg = (v, dflt) => {
    const n = Number(v)
    return Number.isInteger(n) && n > 0 ? n : dflt
  }
  const maxFiles = intCfg(cfg.maxFiles, 30)
  const maxDepth = intCfg(cfg.maxDepth, 4)
  // ⚠️ `maxFileBytes` 也删了：它唯一的使用者是 `readFileTail`，
  // 而 `readFileTail` 在提醒模式里已经**没有任何调用者**（只留作导出函数给单测）。
  // 继续读这个配置就是"看起来能调、实际零影响"。
  const logFile = cfg.logFile || ''
  const debugLog = cfg.debugLog === true

  if (!enabled) return

  const log = ctx.logger ? ctx.logger(PLUGIN) : null

  /**
   * 写日志。文件写失败**不能影响主流程**（审查本身比日志重要），
   * 所以每次都吞掉异常；同时无条件走 `log`/console，保证至少有一个通道能看到。
   */
  function logLine(text) {
    const line = '[' + new Date().toISOString() + '] ' + text
    if (logFile) {
      try {
        fs.appendFileSync(logFile, line + '\n', 'utf8')
      } catch {
        /* 日志写失败不影响审查 */
      }
    }
    try {
      // ⚠️ 2026-11-11 修：Cordis 的 `ctx.logger(name)` 返回的是**带
      // info/warn/error/debug 方法的 Logger 对象**（vendor/cordis/src/context.ts:27，
      // 真实用法 `ctx.logger('loader').info(...)`），不是可调用函数。
      // 旧代码写的是 `log(line)` —— 在真实宿主里每次都抛 TypeError 并被下面的
      // catch 吞掉，于是 **logger 通道一直是死的**；文件通道（logFile）正常，
      // 所以这个 bug 一直没暴露。两条通道的形状必须同时兼容。
      if (typeof log === 'function') {
        log(line)
      } else if (log && typeof log.info === 'function') {
        log.info(line)
      } else if (log && typeof log.debug === 'function') {
        log.debug(line)
      } else {
        console.error(PLUGIN + ': ' + line)
      }
    } catch {
      /* logger 自己抛错也不能毁掉 turn */
    }
  }

  /**
   * 本轮的改动：`Map<agentKey, { changes: Map<key, change>, shells: string[], turn }>`。
   */
  const batches = new Map()

  /**
   * **本 turn 已审次数**：`Map<agentKey + '#' + turn, number>`。
   *
   * ⚠️ 为什么不能挂在 `batches` 上（第一版就是那么写的，防自循环**完全失效**）：
   * `turn-stopping` 的第一件事是 `batches.delete(key)`（批次用后即清），
   * 而 `steer` 让本轮多跑的那个 step 里，`post-execute` 会调 `batchOf()` **新建**
   * 一个 `reviews: 0` 的批次 —— 于是"达上限"的判断永远看到 0。
   * 审查者 2026-10-28 用忠实复刻 `agent.ts:316-321` 的 mock 实测：
   * 设 `maxReviewsPerTurn=2`，同一个 turn 起了 **8 次**审查。
   *
   * 所以计数必须挂在一个**比批次活得更久**的维度上：`agentKey + '#' + turn`。
   * 同一个 turn 内被 steer 出来的所有 step 共享这一个计数。
   */
  const reviewsByTurn = new Map()

  /**
   * 清掉过老的 turn 计数，避免进程级 Map 无限增长。
   *
   * 只留最近 `KEEP_TURNS` 个 turn：被 blocked / aborted 的 turn 走不到
   * `turn-stopping`，它的计数不会被主动清 —— 靠这个滚动窗口兜住，
   * 而不是指望"每个 turn 都会正常收尾"。
   */
  const KEEP_TURNS = 8
  function pruneTurnCounters(currentTurn) {
    if (reviewsByTurn.size <= KEEP_TURNS * 4) return
    for (const k of reviewsByTurn.keys()) {
      const at = k.lastIndexOf('#')
      const n = Number(k.slice(at + 1))
      if (!Number.isFinite(n) || currentTurn - n > KEEP_TURNS) reviewsByTurn.delete(k)
    }
  }

  // 曾经这里有 `if (appliedContexts.has(ctx)) return` 的去重卫兵。
  // 它是无效的，而且**永远**无效：cordis 每次 `ctx.plugin()` 都 new 一个 Fiber，
  // apply 收到的 ctx 是 `parent.extend()` 造的**新对象**，WeakSet 永不命中。
  // 详见文件顶部那段说明。删掉它，别留一个永远为假的判断骗人。

  function batchOf(key) {
    let b = batches.get(key)
    if (!b) {
      b = { changes: new Map(), shells: [], turn: 0 }
      batches.set(key, b)
    }
    return b
  }

  // ── 派发侧状态已删除（2026-11-12）───────────────────────────────────
  // pendingReviews / REVIEW_TTL_MS / reviewStalls / dispatchUnavailable /
  // persistPending / restorePending / .review-on-turn-pending.json
  // 都只服务于「插件自己派发审查」这条已废除的路径。插件现在**只提醒**，
  // 不持有任何子代理生命周期，也就不需要任何挂起槽或落盘恢复。
  //
  // 若 logFile 同目录还留着旧的 .review-on-turn-pending.json，是历史残留：
  // 里面是上一版派发跑完但没注入的结论。删除即可（不再有任何代码读它）。

  // ── 钩子 1：记录（热路径，尽量零成本）────────────────────────────────
  ctx.on('tools/post-execute', async (exec, result, next) => {
    try {
      if (!exec) return next()
      // 工具自己失败 → 大概率没改文件；不记录（失败路径不送审，避免噪音）
      if (result && result.isError) return next()

      const agent = exec.agent
      if (!agent) return next()
      const key = agentKey(agent)
      const b = batchOf(key)
      // ⚠️ 这里**不**记 turn：`ToolExecution`（core/tools 的 exec）没有 `turn` 字段，
      // 第一版写 `b.turn = Number(exec.turn) || b.turn` 恒得 0，是死状态。
      // turn 号只在 `agent/turn-stopping` 的 payload 里有，那里直接用。

      const name = exec.name
      if (MUTATING_TOOLS.has(name)) {
        const change = changeOf(exec)
        if (change) {
          const abs = path.isAbsolute(change.file)
            ? change.file
            : path.resolve(workspaceCwd(agent) || process.cwd(), change.file)
          // ⚠️ 每次 edit 独立成条，**不合并**。
          // 合并成"最早的 before + 最新的 after"在一轮改同一文件不同区域时，
          // 会得到一段从未存在过的 diff，而 prompt 会把它渲染成合法改动对 ——
          // reviewer 据此得出的结论比不给更糟。用序号做 key 让它们并列存在。
          const seqKey = abs + '#' + b.changes.size
          b.changes.set(seqKey, {
            file: abs,
            tool: change.tool,
            before: change.before,
            after: change.after,
            editIndex: b.changes.size + 1,
          })
        }
        return next()
      }

      // shell / 代码执行类：这里**不解析它改了哪个文件**，只记"有写嫌疑"，
      // 并把**命令原文**留下（非 git 目录里它就是唯一的审查对象）。
      if (SHELL_TOOLS.has(name)) {
        const args = exec.arguments
        const text = args && typeof args === 'object'
          ? String(args.command || args.code || args.script || args.text || '')
          : ''
        if (text && looksLikeShellWrite(text)) {
          b.shells.push(text)
        }
        return next()
      }

      return next()
    } catch (e) {
      // 记录失败绝不能阻断工具调用链：这里只留痕，然后放行。
      try {
        logLine('记录改动时出错（已忽略）：' + (e && e.message ? e.message : String(e)))
      } catch {
        /* 连留痕都失败就只能放弃 */
      }
      return next()
    }
  })

  // ── 钩子 2：结算（turn 结束，这里才是唯一决定"要不要审"的地方）──────
  ctx.on('agent/turn-stopping', async (payload) => {
    const agent = payload && payload.agent
    if (!agent) return
    // 用户要求（2026-12-15 新需求）：**所有 agent + 主模型**都注入「审查待办」。
    // 因此不再按 delegationDepth 过滤（主会话 / 一级 / 二级及更深一视同仁；
    // 之前 depth>=2 直接 return 的规则已删）。其余既有逻辑不变：没改代码不提醒、
    // 用户中止不提醒、maxReviewsPerTurn 防自循环、非代码改动不提醒。
    const key = agentKey(agent)

    // ── 步骤 2 已删除（2026-11-12）：不再有「上一轮派发的结论」要兑现 ──
    // 本插件不派发子代理，也就没有 pendingReviews 这条通道。

    const b = batches.get(key)
    // ⚠️ 必须**先删除再处理**：这个钩子是 await 的，处理期间若有并发 turn
    // 结束（不同 agent 不会，但同一 agent 的下一 turn 不会在此刻开始），
    // 重新取到同一份批次会重复审同一批改动。
    batches.delete(key)
    if (!b) return
    if (b.changes.size === 0 && b.shells.length === 0) return // C 方案：没改动 → 零开销放行

    // ⚠️ 用户按了 Stop 就**在这里**收手，不要等到 steer 之前才判。
    //
    // 这条判断之前放在 steer 前一步，于是被中止的轮次仍然会白做
    // `repoRootOf`（git rev-parse，5 秒超时）+ `gitChangedFiles` + `expandDirs`，
    // 而且 `reviewsByTurn` 的计数也已经 +1 —— 下一次真的需要提醒时额度少了。
    //
    // 为什么 aborted 时**不能** steer：`send(msg,'next-step',true)` 会被改投到
    // `next-turn` 并 latch wake，`kick()` 的 finally 再 `wakeDriver()`，
    // 结果**凭空多出一轮**，内容只有这条提醒。
    if (payload.signal && payload.signal.aborted) {
      logLine('本轮已被用户中止（signal aborted），跳过提醒（不做 git、不计数）')
      return
    }

    const workspace = workspaceCwd(agent)
    const toplevel = repoRootOf(workspace)

    // ── 汇总这一轮到底改了什么 ────────────────────────────────────────
    let files = [...b.changes.values()]
    let unexpanded = 0
    if (b.shells.length > 0) {
      const dirty = gitChangedFiles(toplevel, key)
      if (dirty && dirty.length > 0) {
        const expanded = expandDirs(dirty, maxDepth, maxFiles * 4)
        unexpanded += expanded.skipped
        for (const f of expanded.files) {
          files.push({ file: f, tool: 'shell', before: null, after: null, editIndex: 0 })
        }
      }
      // 非 git 目录（或 git 没报出变化）：**把命令本身交出去**。
      // 这在非 git 工作区很常见 —— 不给命令的话 reviewer 只会拿到
      // 一个不存在的伪路径，然后只能回 no_code，等于把 40% 浪费搬过来。
      if (!toplevel || !dirty || dirty.length === 0) {
        for (const cmd of b.shells) {
          files.push({
            file: '(shell)',
            tool: 'shell',
            before: null,
            after: null,
            shellCommand: cmd,
            editIndex: 0,
          })
        }
      }
    }

    // 类型过滤。目录条目（DIRECTORY_CAPTION / 无后缀）一律送审：
    // 它是一句"这里还有东西"，本身就值得让 reviewer 知道。
    const seen = new Set()
    const reviewable = []
    for (const f of files) {
      if (!f || typeof f.file !== 'string') continue
      const dedupe = f.file + '\u0000' + (f.editIndex || 0) + '\u0000' + (f.shellCommand || '')
      if (seen.has(dedupe)) continue
      seen.add(dedupe)
      if (f.shellCommand || f.file === '(shell)' || isReviewable(f.file)) reviewable.push(f)
    }
    if (reviewable.length === 0) {
      if (debugLog) logLine('本轮无可审改动（' + files.length + ' 项都在排除名单里），跳过')
      return
    }

    // ── 防自循环：同一个 turn 最多审 N 次 ───────────────────────────
    //
    // steer 会让本轮多跑一个 step；那个 step 若又改了文件，下一次 turn-stopping
    // 会再进来。reviewer 只要坚持 fail（误判、或 findings 修不掉），这个环就无限转，
    // 每圈一次完整 reviewer 会话。用户看到的是"这一轮永远不结束"。
    //
    // ⚠️ 计数必须挂在 **turn 维度**（`reviewsByTurn`），不能挂在 `b` 上：
    // `batches.delete(key)` 在上面就已经执行了，而 steer 出来的下一个 step
    // 会重建一个全新的批次 —— 挂在 b 上的计数每圈都从 0 开始，上限永远不触发。
    // `payload.turn` 类型上必存在，但**不能**用 `Number(x) || 0` 兜底：
    // 缺失时全部落到同一个 `#0` key，等于让所有 turn 共享一个额度 ——
    // 实测 5 个真实 turn 只审了 2 次（fail-closed，误伤正常审查）。
    // 缺失时**不计数**（fail-open）：宁可多审一次，也不要让上限在正常场景下生效。
    const turnNo = typeof payload.turn === 'number' && Number.isFinite(payload.turn)
      ? payload.turn
      : null
    const turnKey = turnNo === null ? null : key + '#' + String(turnNo)
    pruneTurnCounters(turnNo === null ? 0 : turnNo)
    const doneReviews = turnKey === null ? 0 : (reviewsByTurn.get(turnKey) || 0)
    if (turnKey !== null && doneReviews >= maxReviewsPerTurn) {
      logLine('turn ' + turnNo + ' 已审 ' + doneReviews
        + ' 次，达上限 ' + maxReviewsPerTurn + '，不再起审查')
      return
    }

    // ── 截断与溢出统计 ────────────────────────────────────────────────
    //
    // ⚠️ 这里**只做算术，不读任何文件**。
    //
    // 第一版在此构造 `changes` 数组，对每个"没有 before/after 的文件"调
    // `readFileTail(f.file, maxFileBytes)` —— 那是为了给审查 prompt 塞文件内容。
    // 现在插件不发审查请求了，`changes` 唯一的用途只剩 `overflow` 的算术，
    // 而 `changes.length` 恒等于 `Math.min(reviewable.length, maxFiles)`。
    //
    // 也就是说：那段循环的全部副作用是每轮在 turn 收尾（await）时
    // 同步读最多 30 个文件 × 256KB，然后丢掉。
    const listed = Math.min(reviewable.length, maxFiles)
    const overflow = reviewable.length - listed
    if (overflow > 0) {
      logLine('本轮改动超过 ' + maxFiles + ' 项，' + overflow + ' 项未列出')
    }
    if (unexpanded > 0) {
      logLine(unexpanded + ' 个目录未展开（深度/条数上限），已作为整目录条目交出')
    }

    // ── 计数（防 steer 自循环）────────────────────────────────────────
    // turnKey 为 null 时（payload.turn 缺失）不计数、不设上限 —— fail-open。
    if (turnKey !== null) reviewsByTurn.set(turnKey, doneReviews + 1)
    const thisReview = doneReviews + 1
    // ⚠️ 这里**不再**算 promptText。
    // 第一版在此调 `reviewPrompt(...)` 组装审查 prompt，而它会走
    // expandDirs + readFileTail 去**读文件内容** —— 现在插件不发审查请求了，
    // 留着就是每轮白读一遍文件。`reviewPrompt` 本身保留（仍是导出函数，
    // 有单测覆盖），但运行时不再调用。
    // ── 送达：只发一条「待办提醒」，审查本身交给主模型 ───────────────
    //
    // ## 为什么这里**不再自己起子代理**
    //
    // 第一版在这里 `await runReviewer(...)` —— 起一个一次性子代理、等它出结论。
    // 三个问题都是这条路带来的：
    //   1. `turn-stopping` 是 await 的，用户在等。审查要多久就卡多久（实测 26~180 秒）
    //   2. 每轮新建一个子代理，reviewer 不记得上一轮审过什么
    //   3. 插件替代主模型做了"要不要审、审到什么程度"的判断
    //
    // 改成：插件只负责**告诉主模型这轮改了什么**，然后把决定权交回去。
    // 主模型手上有常驻 reviewer（agent_teams member / subagent），可以持续复用，
    // 也可以判断"这次不值得审"。插件不再持有任何子代理生命周期。
    //
    // （abort 检查在上面已经做过了 —— 放在这里太晚：那之前已经跑完
    //   `repoRootOf` 的 git、`gitChangedFiles`、`expandDirs`，还吃掉了额度。）
    const listing = reviewable.slice(0, maxFiles).map((c) => '- `' + (c.file || '(shell)') + '`'
      + (c.editIndex ? '（第 ' + c.editIndex + ' 处）' : '')
      + (c.shellCommand ? '（命令已执行）' : ''))
    // 两处口径必须来自同一个真源：`listing` 是 `reviewable` 的前缀，
    // 所以"没列出来的"就是 `reviewable.length - listing.length`。
    // （早先这里有两套独立推导：`listed` 走 Math.min、`listing` 走 slice，
    //   今天相等，但一旦有人给 listing 加过滤就会静默错位。）
    const more = reviewable.length > listing.length
      ? '\n\n（还有 ' + (reviewable.length - listing.length) + ' 项未列出）'
      : ''
    // ⚠️ 未展开的目录**必须**出现在提醒正文里，不能只进日志。
    //
    // 这条提醒是主模型唯一的输入通道。而 `expandDirs` 在 flat/深度/条数
    // 超限时是直接 `continue` 丢掉条目的（连目录条目都不留），
    // 所以"这一轮改动了 N 处"可能比真实改动少几十上百项，
    // 读起来却像一份完整清单 —— 那会让"要不要审"这个判断建立在错的基数上。
    const unexpandedNote = unexpanded > 0
      ? '\n（另有 ' + unexpanded + ' 项因数量/深度上限未展开，上面的清单不完整）'
      : ''
    // ⚠️ 这段文案被真机改了三轮才定型，别再把"说理"加回来。
    //
    // 教训（每一条都是实测，不是推测）：
    //   1. 第一版只有"不要为每次审查新建子代理" → 模型照建。**条件式指令
    //      没有配套的检查动作，模型就默认"没有"**。
    //   2. 第二版加了"先查" + "硬规则/别搞混/没有第三种做法" → 篇幅涨到 15 行，
    //      而实测本会话 `agent_teams_status` 直接报错（没有 active team），
    //      唯一可用的是 Team 版 `send_message({target})`。文案里那两条
    //      跑不通的路径占了正文，唯一可行的那条只以否定句出现。
    //   3. 现在：**动作放第一行，工具名/参数名/目标名三样齐全，语气词全删**。
    //
    // 依据：`tool-agent-team/src/roster.ts:43-55` 的 `resolveActiveMember`
    // 只按 `name` 精确匹配，**不认 id** —— 所以 `list_agents` 返回的 id 是个陷阱。
    // 而 `tool-subagent-control/src/list-agents.ts:77` 会过滤掉不可续期子代理，
    // 所以"一次性 subagent 不记得上一轮"是机制事实，不是修辞。
    // 4. 第四轮：审查者拿到的一直是**文件清单 + "改了什么"的转述**，等于让它凭描述审代码
    //    —— 描述里没写的 bug 它永远看不见。改为要求贴**代码原文**。
    // 5. 第五轮（本次，审查抓到三处"自我失效"）：
    //    A. 原来示例写成 `message:"<代码原文>"` —— **定界符选错**。它要求贴的代码里全是
    //       双引号，照抄骨架会产出语法坏掉的调用。改为**不预写带引号的载荷**，只给占位符，
    //       并明说"代码里有引号，按工具参数正常转义"。
    //    B. "改动前后各贴一次"对真实文件不可行（本文件 65KB / 1285 行 → 130KB 塞一条消息）。
    //       **做不到的指令会被整段忽略**，那这次改进就白做。改为 diff + 所在函数全文。
    //    C. 审查范围漏了本会话真实踩过的两类：旧逻辑被弄坏（回归）、验证假绿。
    //       把重叠的 bug/逻辑与边界合并，腾出位置。
    // ⚠️ 文案口径（2026-11-12 起）：**由主模型判断要不要审，要审就自己起子代理**。
    //
    // 这段文案被改过三轮，每一轮都对应一次契约漂移，别再往回改：
    //   · 第一版「要审就交给常驻 reviewer」—— 那时插件确实不派发，是对的；
    //   · 11-08「不需要你再转给常驻 reviewer / 不派发就不必做任何事」—— 插件自己
    //     派发后，为了不重复劳动把模型劝退。**而派发那条路长期失败**（宿主没有
    //     `start`），净效果是「只提醒、没审查、模型也不动手」；
    //   · 现在（11-12）派发块已删除，决定权必须回到主模型，文案也照此写。
    // `_finish` / `followup` 等派发时代的符号在本文件中已不存在，别照着旧注释找。
    const notice = '【审查待办】自上次提醒以来改动了 ' + reviewable.length + ' 处代码相关对象：\n\n'
      + listing.join('\n') + more + unexpandedNote + '\n\n'
      + '**要不要审，由你判断** —— 只改注释/格式、或改动明显无风险时可以跳过，跳过就不必做任何事。\n'
      + '**要审就自己起子代理**（subagent / subagent_fork），不要只说「我会审」而不动手；'
      + '同一批改动尽量复用同一个审查会话，别每轮新建（新建的不记得上一轮审过什么）。\n'
      // 2026-12-01：加召回提示。**不给自动召回**——实测过的两条路都不通：
      //   · dsh-mistake-ledger 按 (tool, scope) 桶匹配 → 100 次失败只纠正 6 次、
      //     每 4 次注入就有 1 次教错（27.48%），根因是桶太粗，已被撤除；
      //   · 按文件路径召回也一样粗（一个 .py 里塞着排序/检索/缓存/IO/并发），
      //     且 _index.json 无 title/正文，只能走 search → execFileSync → 阻塞
      //     （turn-stopping 是 await 的，上一代 review-gate 就死在这）。
      // 所以这里**只给提示，不做召回**：模型知道本轮上下文，能拼出比"文件名"更好的 query。
      //
      // 2026-12-05：加「有多少条元经验可查」。用户要求自动审查的消息注入与经验联动。
      //   **仍然不做召回**（只是把条数说出来，让模型知道"那边有东西可查"），
      //   所以不引入任何阻塞调用——计数走 `countMetaExperience()`，读 _index.json
      //   的 tags 字段并按 mtime 缓存（见该函数注释）。
      + (cfg && typeof cfg.metaExperienceRoot === 'string' && cfg.metaExperienceRoot.trim()
        ? '**动手前先召回**：拿这轮改动的文件名/模块名检索已有的经验/记忆（若宿主提供相关工具）。一次召回比从头猜便宜。\n'
        : '')
      + metaExperienceHint(cfg) + '\n'
      + '审查范围：bug / 与设计的错配 / **旧逻辑是否被弄坏（回归）** / **验证是否假绿**'
      + ' / 失败路径与并发副作用 / 设计本身对不对。\n'
      // 2026-12-06：加「审查缺陷要入料」。用户问过「元经验为什么这么少」——
      // 查出来本会话 4 轮审查抓到 20+ 个真缺陷，**一条都没进 MISTAKES.md**，
      // 修完就丢了，所以元经验一直停在个位数。
      // 这里**只提醒不强制**（同一条契约：不阻塞 turn-stopping）。
      + '**审完的缺陷要入料**：每抓到一个真缺陷，按「现象 / 实测 / 根因 / 防法」四栏记录下来'
      + '（若项目有缺陷台账或经验库，写入对应位置）——**修完就丢掉的坑等于没踩过**。'
      + '同一形态出现 2 次，就该抽成一条元经验（思考什么 / 如何思考 / 为什么）。\n'
      + '审完把结论告诉用户；发现真缺陷就修，不要只报告。'
    try {
      agent.steer(makeUserMessage(notice, PLUGIN))
      logLine('turn ' + (payload.turn || '?') + ' 第 ' + thisReview + ' 次提醒：'
        + reviewable.length + ' 项')
    } catch (e) {
      logLine('提醒送达失败（steer 抛错）：' + (e && e.message ? e.message : String(e)))
    }

    // ── 步骤 3 已删除（2026-11-12）：本插件**不再派发审查子代理** ────────
    //
    // 设计契约（README.md:3-5、:24、:69）写得很清楚：
    //   「在 turn 结束时，把这一轮改了什么交给主模型，由它决定要不要审查。
    //    **插件只提醒，不执行审查。** 插件不持有任何子代理生命周期。」
    //
    // 但 2026-11-08 那次「异步派发接线」把决定权又拿回插件手里：turn-stopping
    // 之后插件自己 startActivation 起一个 reviewer，同时把提醒文案改成
    // 「不需要你再转给常驻 reviewer」「不派发就不必做任何事」——**模型被明确
    // 告知不要自己审**。两处叠加的净效果是：提醒发了，但模型不动手，而派发
    // 那条路因为宿主没有 `start` 方法（后改 startActivation）长期静默失败。
    // 症状就是用户看到的「有提醒、没审查、模型也不动手」。
    //
    // 现在恢复成设计的样子：只有提醒，决定权在主模型。
    // 相关的 pendingReviews / persistPending / reviewStalls / dispatchUnavailable
    // 一并删除（它们只服务于派发侧）。
  })
}

module.exports = {
  name: PLUGIN,
  /**
   * 声明需要的服务。`subagents` 用 `get` 探测（可选），所以不写进 inject
   * —— 写成硬依赖会让"没装 subagents 的环境"整个插件加载失败，
   * 而审查降级成"跳过"是完全可以接受的。
   */
  inject: [],
  apply,
}

// ── 给测试用 ──────────────────────────────────────────────────────────
module.exports.parseVerdict = parseVerdict
module.exports.reportText = reportText
module.exports.makeUserMessage = makeUserMessage
module.exports.isReviewable = isReviewable
module.exports.changeOf = changeOf
module.exports.agentKey = agentKey
module.exports.reviewPrompt = reviewPrompt
module.exports.renderChange = renderChange
module.exports.extractText = extractText
module.exports.withTimeout = withTimeout
// 2026-12-05：元经验条数（用户要求「自动审查消息注入与经验联动」）。
// 导出是为了让 verify.cjs 能直接测——**没被跑到的函数等于没有**。
module.exports.countMetaExperience = countMetaExperience
module.exports.metaExperienceHint = metaExperienceHint
module.exports.summarizeMistakes = summarizeMistakes
module.exports.summarizeMetaExperience = summarizeMetaExperience
module.exports.defaultMistakesPath = defaultMistakesPath
module.exports.resetAttentionCaches = resetAttentionCaches
module.exports.ATTENTION_LIMIT = ATTENTION_LIMIT
module.exports.MISTAKES_MAX_BYTES = MISTAKES_MAX_BYTES
module.exports.EXPERIENCE_MAX_BYTES = EXPERIENCE_MAX_BYTES
module.exports.looksLikeShellWrite = looksLikeShellWrite
module.exports.stripLiterals = stripLiterals
module.exports.expandDirs = expandDirs
module.exports.readFileTail = readFileTail
module.exports.gitChangedFiles = gitChangedFiles
module.exports.repoRootOf = repoRootOf
module.exports.contentFingerprint = contentFingerprint
module.exports.MUTATING_TOOLS = MUTATING_TOOLS
module.exports.SHELL_TOOLS = SHELL_TOOLS
module.exports.UNREVIEWABLE_EXTENSIONS = UNREVIEWABLE_EXTENSIONS
module.exports.REVIEWABLE_ALWAYS = REVIEWABLE_ALWAYS
module.exports.REVIEWABLE_PATH_FRAGMENTS = REVIEWABLE_PATH_FRAGMENTS
module.exports.CONFIG_NAME_HINT = CONFIG_NAME_HINT
module.exports.DIRECTORY_CAPTION = DIRECTORY_CAPTION
module.exports.DEFAULT_PROVIDER = DEFAULT_PROVIDER
module.exports.DEFAULT_MAX_REVIEWS_PER_TURN = DEFAULT_MAX_REVIEWS_PER_TURN
