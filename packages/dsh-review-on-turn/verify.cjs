/**
 * dsh-review-on-turn 的单元测试。
 *
 * 设计取向：**优先测"能加载"和"纯函数"**。
 * 因为交付前实测过一次硬错误：`extractText` 定义在 `apply()` 闭包里、
 * 却在模块顶层被 `module.exports` 引用 —— `node --check` 语法通过，
 * 但 `require()` 直接 `ReferenceError`，**整个插件加载失败且宿主不报错**。
 * 所以这个套件第一件事就是真 `require` 一次。
 */

const assert = require('node:assert')
const path = require('node:path')
const fs = require('node:fs')

let pass = 0
let fail = 0
const failures = []

/**
 * 比较两个值（`JSON.stringify(actual) === JSON.stringify(expected)`）。
 *
 * ## 一个被显式支持的第二种调用形态
 *
 * `check(name, cond, detail)` —— 第 2 参是**布尔**、第 3 参是**字符串说明**时，
 * 按"断言条件成立"处理，字符串是失败时的详情（而不是期望值）。
 *
 * 为什么允许：本轮补充的用例大量是这种形态（`check('没卡死', elapsed < 3000,
 * 'elapsed=152ms')`），它们的第三个参数是**说明**不是期望值。
 * 不加这个分支的话，失败信息会长成 `期望 "elapsed=152ms"，实际 true` ——
 * 看起来像断言写错，其实是参数错位，排查会白花很久。
 *
 * 这个分支安全的前提：正常的比较式断言不会出现"布尔 vs 字符串"这种组合
 * （比较一个布尔和一个字符串没有语义）。全套件已核对，无此类调用。
 */
/**
 * 安全取第 i 条 steer 的纯文本。
 *
 * 为什么需要：原写法是 `h.steered[0].content[0].text`，当 `steered` 为空
 * （比如被测实现没发提醒、或上游断言已经失败）时抛 TypeError，
 * 整套用例就此中断 —— 报告只剩一行堆栈，后面所有 check 一个都不跑。
 * 那会把「断言该失败」变成「套件崩溃」，两者共用同一个非零退出码。
 *
 * 返回 '' 时，后续 `t.includes(...)` 会自然地失败成一条可读断言，
 * 而不会掩盖掉它后面那些用例。
 */
/**
 * 只数**提醒**条数（不含审查结论注入）。
 *
 * 2026-11-11 起插件会「完成即注入」——结论也走 steer，于是 h.steered 里
 * 同时混着「【审查待办】…」提醒和「【审查待办 · 上一轮改动】…」结论。
 * 额度测试原来数 h.steered.length，会把注入也算成提醒次数（实测 2 → 4）。
 */
/**
 * 取出**真正的审查结论注入**消息（以 `【审查待办 · 上一轮改动】` **开头**）。
 *
 * ⚠️ 不能用 `/标记/.test(文本)`：提醒正文自己就写着
 * 「结论会在下一轮以「【审查待办 · 上一轮改动】」开头注入」，
 * 于是包含匹配在只有提醒时也恒为真 —— 13c9/13c12 因此假绿/假红过一次（实测）。
 */
function injectedTexts(h) {
  return (h && h.steered ? h.steered : [])
    .map((m) => ((m.content && m.content[0] && m.content[0].text) || ''))
    .filter((t) => t.startsWith('【审查待办 · 上一轮改动】'))
}

function noticeCount(h) {
  return (h && h.steered ? h.steered : []).filter((m) => {
    const c = m && m.content && m.content[0]
    return ((c && c.text) || '').startsWith('【审查待办】')
  }).length
}

function textOf(h, i) {
  const idx = typeof i === 'number' ? i : 0
  const m = h && h.steered && h.steered[idx]
  const c = m && m.content && m.content[0]
  return (c && c.text) || ''
}

function check(name, actual, expected) {
  let okFlag
  let detail
  if (typeof actual === 'boolean' && typeof expected === 'string') {
    // cond + 说明 的形态
    okFlag = actual
    detail = expected
  } else {
    okFlag = JSON.stringify(actual) === JSON.stringify(expected)
    detail = '期望 ' + JSON.stringify(expected) + '，实际 ' + JSON.stringify(actual)
  }
  if (okFlag) pass += 1
  else {
    fail += 1
    failures.push(name + '\n      ' + detail)
  }
}

// ── 1. 加载自检（必须排第一）───────────────────────────────────────────
let gate
try {
  gate = require('./index.js')
} catch (e) {
  console.error('  ✗ 插件加载失败：' + e.message)
  process.exit(1)
}
check('name 正确', gate.name, 'dsh-review-on-turn')
check('apply 是函数', typeof gate.apply, 'function')
check('inject 是数组', Array.isArray(gate.inject), true)

// ── 2. 导出完整性（缺任何一个 → 测试跑不起来，且是"沉默"的）───────────
for (const key of [
  'parseVerdict', 'reportText', 'makeUserMessage', 'isReviewable',
  'changeOf', 'agentKey', 'reviewPrompt', 'extractText',
  'MUTATING_TOOLS', 'SHELL_TOOLS', 'UNREVIEWABLE_EXTENSIONS',
  'REVIEWABLE_ALWAYS', 'REVIEWABLE_PATH_FRAGMENTS', 'DIRECTORY_CAPTION',
]) {
  check('导出 ' + key, typeof gate[key] !== 'undefined', true)
}

// ── 3. makeUserMessage：缺 id 会让会话下次加载时炸（真事故）───────────
{
  const m = gate.makeUserMessage('正文', 'my-plugin')
  check('有 id 字符串', typeof m.id, 'string')
  check('id 非空', m.id.length > 0, true)
  check('role 是 user', m.role, 'user')
  check('content 是数组', Array.isArray(m.content), true)
  check('content[0].type', m.content[0] && m.content[0].type, 'text')
  check('content[0].text', m.content[0] && m.content[0].text, '正文')
  // v4 admission 拒收裸 'plugin'，必须带生产者前缀（见 index.js makeUserMessage 注释）
  check('source.kind', m.source && m.source.kind, 'plugin:my-plugin')
  check('source.plugin', m.source && m.source.plugin, 'my-plugin')
  // 两次调用 id 必须不同（否则会在 inbox 的 id 去重处撞车）
  check('两次 id 不同', gate.makeUserMessage('a', 'p').id !== gate.makeUserMessage('b', 'p').id, true)
}

// ── 4. isReviewable：代码审、数据/文档不审 ─────────────────────────────
check('ts 源码', gate.isReviewable('src/a.ts'), true)
check('js 源码', gate.isReviewable('index.js'), true)
check('py 源码', gate.isReviewable('train.py'), true)
check('notes.md 不审', gate.isReviewable('notes.md'), false)
check('data.json 不审', gate.isReviewable('data.json'), false)
check('x.zstd 不审', gate.isReviewable('session.v3.jsonl.zstd'), false)
check('x.log 不审', gate.isReviewable('a.log'), false)
check('图片不审', gate.isReviewable('a.png'), false)
check('模型权重不审', gate.isReviewable('m.pt'), false)

// ── 5. isReviewable：白名单必须把配置捞回来（漏了 = 静默不审）──────────
check('package.json 审', gate.isReviewable('package.json'), true)
check('tsconfig.json 审', gate.isReviewable('tsconfig.json'), true)
check('tsconfig.build.json 审', gate.isReviewable('tsconfig.build.json'), true)
check('jsconfig.json 审（关键字）', gate.isReviewable('jsconfig.json'), true)
check('settings.json 审（关键字）', gate.isReviewable('settings.json'), true)
check('Cargo.lock 审', gate.isReviewable('Cargo.lock'), true)
check('poetry.lock 审', gate.isReviewable('poetry.lock'), true)
check('cordis.patch.yml 审', gate.isReviewable('cordis.patch.yml'), true)
check('AGENTS.md 审', gate.isReviewable('AGENTS.md'), true)
check('README.md 审', gate.isReviewable('README.md'), true)

// ── 6. ★ 路径片段白名单：相对路径必须命中 ────────────────────────────
// 这是交付前被审查者抓到的真 bug：片段带前导 `/`，而 write 工具常传相对路径，
// 于是 `.agent-presets/x.json` 被判"不审"——白名单对相对路径整体失效。
check('.agent-presets 相对路径', gate.isReviewable('.agent-presets/my-preset.json'), true)
check('.agent-presets 相对反斜杠', gate.isReviewable('.agent-presets\\my-preset.json'), true)
check('.dsh/rules 相对路径', gate.isReviewable('.dsh/rules/01-execute.md'), true)
check('.agent-presets 绝对路径', gate.isReviewable('C:/H/.agent-presets/x.json'), true)
check('.agent-presets 绝对反斜杠', gate.isReviewable('C:\\H\\.agent-presets\\x.json'), true)
check('profiles 相对路径', gate.isReviewable('profiles/desktop/cordis.patch.yml'), true)

// ── 7. 失败安全：给错值时必须退回"审"────────────────────────────────
check('空串 → 审', gate.isReviewable(''), true)
check('null → 审', gate.isReviewable(null), true)
check('undefined → 审', gate.isReviewable(undefined), true)
check('数字 → 审', gate.isReviewable(123), true)
check('对象 → 审', gate.isReviewable({}), true)
check('无后缀 → 审', gate.isReviewable('Makefile'), true)
check('点开头 → 审', gate.isReviewable('.gitignore'), true)
check('目录名带点', gate.isReviewable('v1.2/a.ts'), true)
check('目录名带点且数据', gate.isReviewable('v1.2/a.json'), false)

// ── 4b. 生成物/缓存/依赖目录不送审（否则 review 提醒被 .debug build-cache 淹没）──
check('.debug 构建缓存不审', gate.isReviewable('packages/dsh-claude-style-fork/.debug/build-cache/brotli/abc'), false)
check('.debug 调试脚本不审', gate.isReviewable('packages/dsh-claude-style-fork/.debug/ab-anim.ps1'), false)
check('build-cache 不审', gate.isReviewable('pkg/build-cache/x.js'), false)
check('node_modules 不审', gate.isReviewable('packages/x/node_modules/y/index.js'), false)
check('.review 临时目录不审', gate.isReviewable('.review-task13-asar/index.js'), false)
check('真实源码仍审', gate.isReviewable('packages/dsh-infinite-mode/index.js'), true)

// ── 8. changeOf：不同工具族的参数拼写都要认 ──────────────────────────
check('file_path + new_string', gate.changeOf({
  name: 'write', arguments: { file_path: '/a/b.ts', new_string: 'x' },
}), { file: '/a/b.ts', before: null, after: 'x', tool: 'write' })
check('path + content', gate.changeOf({
  name: 'write', arguments: { path: 'a.ts', content: 'y' },
}), { file: 'a.ts', before: null, after: 'y', tool: 'write' })
check('old_string + new_string', gate.changeOf({
  name: 'edit', arguments: { file_path: 'a.ts', old_string: 'o', new_string: 'n' },
}), { file: 'a.ts', before: 'o', after: 'n', tool: 'edit' })
check('无路径 → null', gate.changeOf({ name: 'write', arguments: {} }), null)
check('无 args → null', gate.changeOf({ name: 'write' }), null)

// ── 9. parseVerdict：三种容错路径 + 判别归一化 ───────────────────────
check('裸 JSON', gate.parseVerdict('{"verdict":"fail","reason":"r","findings":[]}').verdict, 'fail')
check('围栏 JSON', gate.parseVerdict('说明：\n```json\n{"verdict":"pass"}\n```').verdict, 'pass')
check('前后有噪声', gate.parseVerdict('结论如下 {"verdict":"no_code"} 以上').verdict, 'no_code')
check('大写归一化', gate.parseVerdict('{"verdict":"FAIL"}').verdict, 'fail')
check('带空格归一化', gate.parseVerdict('{"verdict":"  pass  "}').verdict, 'pass')
check('未知 verdict → unparsed', gate.parseVerdict('{"verdict":"whatever"}').verdict, 'unparsed')
check('非 JSON → unparsed', gate.parseVerdict('我就说不清').verdict, 'unparsed')
check('空输入 → unparsed', gate.parseVerdict('').verdict, 'unparsed')
check('findings 非数组 → 空数组', gate.parseVerdict('{"verdict":"fail","findings":"x"}').findings, [])
check('findings 含 null 被过滤', gate.parseVerdict('{"verdict":"fail","findings":[null,{"problem":"p"}]}').findings.length, 1)
// ⚠️ 2026-11-11 真机缺陷回归：reviewer 在 JSON 字符串里写裸双引号，
// 整段变成非法 JSON，前三层容错全失败 → 结论以 UNPARSED 注入、审查白跑。
{
  const dirty = '{"verdict":"no_code","reason":"代码用了 delivery:' + "'caller'" + '，"已派发" 也只在 activation 兑现后才写","findings":[]}'
  const r = gate.parseVerdict(dirty)
  check('字符串内裸双引号：verdict 仍可解析', r.verdict, 'no_code')
  check('字符串内裸双引号：reason 完整保留', r.reason.includes('已派发'), true)
}
// findings 里也含裸引号：明细只能放弃，但 verdict 与 reason 必须仍然可用
// （第四层宽松提取的降级边界 —— 不能因为 findings 坏掉就把整条结论丢掉）
{
  const dirtyFindings = '{"verdict":"fail","reason":"有一处越界","findings":[{"problem":"用了 "x" 这个值"}]}'
  const r = gate.parseVerdict(dirtyFindings)
  check('findings 含裸引号：verdict 仍可用', r.verdict, 'fail')
  // 审查 2026-11-11 指出：原来只断言 length>0，钉不住降级边界 ——
  // 若将来 lenientArray 返回截断但仍可 parse 的片段，这条用例不会红。
  check('findings 含裸引号：reason 精确等于原值', r.reason, '有一处越界')
  check('findings 含裸引号：明细降级为空数组（钉死边界）', r.findings.length, 0)
}
// 第五层：reviewer 完全不输出 JSON、只写自然语言结论（真机 2026-11-11 实测）
{
  const r1 = gate.parseVerdict('本轮只有临时脚本，无可审内容。结论不变：`pass`。')
  check('自然语言「结论不变：pass」→ pass', r1.verdict, 'pass')
  check('自然语言兜底：reason 保留原文', r1.reason.includes('结论不变'), true)
  check('自然语言「判决：fail」→ fail', gate.parseVerdict('发现越界。判决：fail').verdict, 'fail')
  // 防误判：解释句里的否定不能被当成结论
  check('自然语言兜底：不误判「不是 fail」', gate.parseVerdict('这次不是 fail，只是文档改动。').verdict, 'unparsed')
}

// ── 10. reportText：fail 必须带"不要声称完成"────────────────────────
{
  const failText = gate.reportText({ verdict: 'fail', reason: 'r', findings: [{ severity: 'high', file: 'a.ts', problem: '空值', fix: '加判空' }] })
  check('fail 含 FAIL', failText.includes('FAIL'), true)
  check('fail 含文件', failText.includes('a.ts'), true)
  check('fail 含问题', failText.includes('空值'), true)
  check('fail 含修法', failText.includes('加判空'), true)
  check('fail 提示不要声称完成', failText.includes('不要声称'), true)
  const passText = gate.reportText({ verdict: 'pass', reason: 'ok', findings: [] })
  check('pass 不含"不要声称"', passText.includes('不要声称'), false)
  const ncText = gate.reportText({ verdict: 'no_code', reason: 'x', findings: [] })
  check('no_code 说明不需要处理', ncText.includes('不需要处理'), true)
  check('null 结论也不抛', typeof gate.reportText(null), 'string')
}

// ── 11. extractText：三种返回形态 ────────────────────────────────────
check('字符串', gate.extractText('abc'), 'abc')
check('output 数组', gate.extractText({ output: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }), 'a\nb')
check('content 数组', gate.extractText({ content: [{ type: 'text', text: 'x' }] }), 'x')
check('嵌套 message.content', gate.extractText({ message: { content: [{ type: 'text', text: 'y' }] } }), 'y')
check('非文本块被忽略', gate.extractText({ output: [{ type: 'reasoning', text: 'r' }, { type: 'text', text: 'k' }] }), 'k')
check('null → 空串', gate.extractText(null), '')
check('对象无内容 → 空串', gate.extractText({}), '')

// ── 12. reviewPrompt：只给事实，不给结论暗示 ─────────────────────────
{
  const p = gate.reviewPrompt([
    { file: '/w/a.ts', tool: 'write', before: 'old', after: 'new' },
    { file: '/w/b.bin', tool: 'shell', before: null, after: null },
  ], '/w')
  check('含工作区', p.includes('/w'), true)
  check('含改动项数', p.includes('2 项'), true)
  check('含 before', p.includes('old'), true)
  check('含 after', p.includes('new'), true)
  check('未读到内容时有说明', p.includes('内容未读取'), true)
  check('含输出格式要求', p.includes('verdict'), true)
}

// ── 端到端用的三个小工具 ────────────────────────────────────────────
//
// `ctx` 只实现插件真正用到的那几样：`on` 收钩子、`get('subagents')` 取服务、
// `logger` 承接日志。**故意不实现别的东西** —— 如果插件用了别的 API，
// 这里会立刻抛错，而不是被一个"万能 mock"悄悄兜住（那正是第一版假绿的来源）。

/**
 * 造一个最小的宿主环境。
 *
 * @param {object} [opts]
 * @param {string} [opts.reviewerReply] 子代理返回的文本（默认 pass 的 JSON）
 * @param {string[]} [opts.providers] 额外认得的 provider 名
 * @returns {{ctx:object, agent:object, starts:Array, steered:Array, logs:Array}}
 *   `starts` 记录"起了几个子代理" —— **现在的契约是它必须一直为空**。
 */
function makeHarness(opts = {}) {
  const starts = []
  const steered = []
  const logs = []
  // ⚠️ 2026-11-11 修：这个假宿主**必须与真实 SubagentRuntime 同形**。
  //
  // 旧版提供的是 `async start(name, request)` —— 真实宿主根本没有这个方法
  // （契约见 packages/subagent/subagent/src/types.ts 的 SubagentActivationSpec：
  //  { provider, label, request, signal, delivery } → startActivation）。
  // 于是测试替插件圆谎：mock 有 start ⇒ 插件判定"可用" ⇒ 测试绿；
  // 真机没有 start ⇒ 插件静默降级 ⇒ 自动审查从未派发（日志 0 次）。
  // 这就是"验证假绿"的完整形态：**mock 的形状不是被测契约的形状**。
  //
  // `opts.oldApiOnly` 用来反向测降级路径：只给 start、不给真 API。
  const subagents = {
    async startActivation(spec) {
      // 忠实复刻 `SubagentRuntime.expectProvider()`：未注册的 provider 名直接抛，
      // 而不是"接受任意名字"。第一版就是在这里假绿的（传插件名也照过）。
      const name = spec && spec.provider
      if (name !== gate.DEFAULT_PROVIDER && !(opts.providers || []).includes(name)) {
        const e = new Error('no subagent provider registered for "' + name + '"')
        e.code = 'NO_PROVIDER'
        throw e
      }
      starts.push({ name, request: spec.request, spec })
      return {
        id: 'child-' + starts.length,
        // `opts.neverSettle` 用来模拟**确定性卡死**：result 是永不 settle 的 Promise。
        // 这是熔断逻辑唯一能测的路径 —— 真实 provider 配错时就是这个形状。
        result: opts.neverSettle
          ? new Promise(() => {})
          : opts.resultDelayMs
            ? new Promise((res) => setTimeout(() => res({
                output: [{ type: 'text', text: opts.reviewerReply === undefined ? '{"verdict":"pass","reason":"ok","findings":[]}' : opts.reviewerReply }],
              }), opts.resultDelayMs))
          : Promise.resolve({
          output: [{ type: 'text', text: opts.reviewerReply === undefined ? '{"verdict":"pass","reason":"ok","findings":[]}' : opts.reviewerReply }],
        }),
        async dispose() {},
      }
    },
  }
  const ctx = {
    handlers: new Map(),
    on(event, fn) {
      const list = ctx.handlers.get(event) || []
      list.push(fn)
      ctx.handlers.set(event, list)
    },
    get(name) {
      return name === 'subagents' ? subagents : undefined
    },
    // `ctx.logger` 是**工厂**：`ctx.logger(scope)` 返回一个带 info/warn/error 的对象。
    // 写成普通对象会让插件在 `apply()` 里就抛 `ctx.logger is not a function` ——
    // 这一条是照插件真实用法（index.js 里 `const log = ctx.logger ? ctx.logger(PLUGIN) : null`）写的。
    logger: (scope) => ({
      info: (msg) => logs.push(String(msg)),
      warn: (msg) => logs.push(String(msg)),
      error: (msg) => logs.push(String(msg)),
      debug: (msg) => logs.push('[' + scope + '] ' + String(msg)),
    }),
  }
  const agent = {
    id: 'main-agent',
    steer: (msg) => {
      // opts.steerThrows：模拟宿主拒绝注入（即时注入失败 → 结论应留给轮末/落盘）
      if (opts.steerThrows) throw new Error('steer rejected by mock')
      steered.push(msg)
      return msg
    },
    // 插件「完成即注入」用的是 followup（独立成轮，不依赖 step 边界）——
    // mock 必须提供它，否则那条路径永远走 catch（测试会假红/假绿）。
    followup: (msg) => {
      if (opts.steerThrows) throw new Error('followup rejected by mock')
      steered.push(msg)
      return msg
    },
  }
  // 「旧宿主」形状：只有 start、没有真实的 activation API。
  // 插件必须**不认**它（旧的假宿主正是这个形状，而它替插件圆了谎）。
  if (opts.oldApiOnly) {
    delete subagents.startActivation
    subagents.start = async (name, request) => {
      starts.push({ name, request })
      return { result: Promise.resolve({ output: [] }), async dispose() {} }
    }
  }
  return { ctx, agent, starts, steered, logs }
}

/** 依次跑某个事件的所有 handler。 */
async function emit(ctx, event, ...args) {
  const list = ctx.handlers.get(event) || []
  for (const fn of list) await fn(...args)
}

/** 造一次 post-execute 的 exec（改一个文件）。 */
function writeExec(agent, file, content, name) {
  return {
    name: name || 'write',
    agent,
    arguments: { file_path: file, content },
  }
}

/**
 * 端到端那一组必须跑在 async 里：它要 `await emit(...)` 逐个打钩子。
 * 1–12 组是纯函数，留在顶层；从这里开始进 main()。
 */
async function main() {
  // ── 13. ★ 端到端：turn-stopping 的行为契约 ────────────────────────
  //
  // ## 这一组测的是「插件只提醒，不执行审查」
  //
  // 第一版在这里起一个一次性子代理、等它出结论。三个问题都从这条路来：
  // turn-stopping 是 await 的（用户在等）、每轮新建（reviewer 不记事）、
  // 插件替代主模型决定"要不要审"。
  //
  // 现在插件只做一件事：把「这轮改了什么」告诉主模型，然后交回决定权。
  // 断言跟着变 —— 看 `steered`（有没有提醒）和 `starts`（**必须为 0**）。

  // ── 13a. 这一轮没改代码 → 零提醒（C 方案的核心收益）──────────────
  {
    const h = makeHarness()
    gate.apply(h.ctx, { logFile: '' })
    await emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 })
    check('无改动：不提醒', h.steered.length, 0)
    check('无改动：不起子代理', h.starts.length, 0)
  }

  // ── 13b. 只改了数据/文档 → 也不提醒（旧插件 40% 浪费的来源）───────
  {
    const h = makeHarness()
    gate.apply(h.ctx, { logFile: '' })
    for (const f of ['notes.md', 'data.json', 'img.png']) {
      await emit(h.ctx, 'tools/post-execute', writeExec(h.agent, f, 'x'), { isError: false }, async () => ({}))
    }
    await emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 })
    check('非代码改动：不提醒', h.steered.length, 0)
  }

  // ── 13c. 改了代码 → 发一条提醒（主链路）───────────────────────────
  //
  // 契约（README.md:3-5、:24、:69）：插件**只提醒，不派发**。提醒里必须
  // 把决定权交回主模型（「要不要审，由你判断」+「要审就自己起子代理」），
  // 而不是像 2026-11-08 那样写「不需要你再转给常驻 reviewer」（那等于
  // 明确告诉模型不要动手，而派发那条路又长期失败 ⇒ 长期只提醒不审查）。
  {
    const h = makeHarness()
    gate.apply(h.ctx, { logFile: '' })
    await emit(h.ctx, 'tools/post-execute', writeExec(h.agent, 'a.ts', 'x'), { isError: false }, async () => ({}))
    await emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 })
    check('改代码：发一条提醒', h.steered.length, 1)
    // ⚠️ 不派发是本契约的核心：`h.starts` 必须为 0。
    // 旧用例在这里断言 `h.starts.length === 1`（「派发了审查子代理」），
    // 正是那条断言把「插件自己派发」锁成了事实契约，掩盖了设计漂移。
    check('改代码：**不**派发子代理（插件只提醒）', h.starts.length, 0)
    const t = textOf(h)
    check('提醒里带文件路径', t.includes('a.ts'), true)
    check('提醒把决定权交回主模型（「由你判断」）', /由你判断/.test(t), true)
    check('提醒要求「要审就自己起子代理」', /自己起子代理|subagent/.test(t), true)
    // 反向断言：这两句是 11-08 的漂移产物，留下来会让模型不动手。
    check('提醒**不再**说「不派发就不必做任何事」', !/不派发就不必做任何事/.test(t), true)
    check('提醒**不再**说「不需要你再转给""常驻 reviewer」',
      !/不需要你再转给|常驻 reviewer/.test(t), true)
  }

  // ── 派发/落盘相关的用例已随「只提醒」契约删除（2026-11-12）──────────
  // 13c5/13c6/13c7/13c8/13c9/13c10/13c11/13c12 测的都是「插件自己派发
  // 审查子代理」这条已废除的路径（派发→下一轮注入、熔断、旧 start 降级、
  // 完成即注入、结论落盘、重启恢复、中止守卫）。它们现在全部无法成立，
  // 保留只会变成「删了代码但断言还在绿」的假象。
  // ── 13c2. ★ 层级契约（2026-11-08 用户要求）─────────────────────────
  //
  // 「主模型和一级代理都需要触发自动审查，二级代理不需要」。
  //
  // 判据是 `SessionHeader.delegationDepth`
  // （core/session/src/types.ts:124-126：absent/0 = 顶层会话，子会话 = 父深度 + 1）。
  //
  // 原实现按 `origin === 'subagent'` 一刀切，把**一级代理也排除了** ——
  // 这条测试就是钉住那个回归：depth=1 必须提醒，depth>=2 必须不提醒。
  //
  // ⚠️ 2026-11-12：这段注释此前**没有用例体**（只有注释，紧接着就是 13c3），
  // 也就是 11-08 明确的「depth=1 必须提醒」判据一直零覆盖，而 README 却声称
  // 第 13 组钉住了层级判据。现在补上：用 depth=1 的 agent 改一个 .ts，
  // 必须产生 1 条提醒（13c4 只覆盖 depth>=2 不提醒，缺了正向那一半）。
  {
    const h = makeHarness()
    const ag = {
      id: 'one-level',
      steer: (msg) => { h.steered.push(msg); return msg },
      session: { header: { id: 'sess-one', origin: 'subagent', delegationDepth: 1 } },
    }
    gate.apply(h.ctx, { logFile: '' })
    await emit(h.ctx, 'tools/post-execute', writeExec(ag, 'a.ts', 'x'), { isError: false }, async () => ({}))
    await emit(h.ctx, 'agent/turn-stopping', { agent: ag, turn: 1 })
    check('一级代理（depth=1）必须提醒', h.steered.length, 1)
    check('一级代理的提醒里带文件路径', textOf(h).includes('a.ts'), true)
  }
  // ── 13c3. 老宿主：`origin:'subagent'` 但**没有** delegationDepth ─────
  //
  // 审查指出这条分支此前零覆盖。实现里是
  //   `Number.isFinite(delegationDepth) ? delegationDepth : 0`
  // 也就是**按主会话处理（fail-open）**：老宿主认不出层级时宁可多提醒一次。
  //
  // 这个取舍是有意的，理由和「防自循环」同一个方向：层级信息缺失是**宿主能力**
  // 的问题，不是这一轮改动的问题；静默把老宿主上的一级代理也排除掉，会让
  // 插件在那类宿主上**完全不工作**，而失败是沉默的（没人会发现）。
  // 代价是多几轮噪音，且 `maxReviewsPerTurn` 仍然兜得住。
  {
    const h = makeHarness()
    const ag = {
      id: 'old-host',
      steer: (msg) => { h.steered.push(msg); return msg },
      session: { header: { id: 'sess-old', origin: 'subagent' } },   // 无 delegationDepth
    }
    gate.apply(h.ctx, { logFile: '' })
    await emit(h.ctx, 'tools/post-execute', writeExec(ag, 'a.ts', 'x'), { isError: false }, async () => ({}))
    await emit(h.ctx, 'agent/turn-stopping', { agent: ag, turn: 1 })
    check('老宿主（无 delegationDepth）按 fail-open 提醒', h.steered.length, 1)
  }

  // ── 13c3b. ★ 所有深度都提醒（2026-12-15 用户新需求）─────────────────
  //
  // 旧规则「depth>=2 不提醒」已废除：用户要**所有 agent + 主模型**都注入
  // 「审查待办」。这条用例同时钉 depth=2 与 depth=3（header 直写、无 options）
  // 都必须提醒。
  {
    const counts = []
    for (const depth of [2, 3]) {
      const h = makeHarness()
      const ag = {
        id: 'depth' + depth + '-header-only',
        steer: (msg) => { h.steered.push(msg); return msg },
        session: { header: { id: 'sess-d' + depth, origin: 'subagent', delegationDepth: depth } },
      }
      gate.apply(h.ctx, { logFile: '' })
      await emit(h.ctx, 'tools/post-execute', writeExec(ag, 'a.ts', 'x'), { isError: false }, async () => ({}))
      await emit(h.ctx, 'agent/turn-stopping', { agent: ag, turn: 1 })
      counts.push(h.steered.length)
    }
    check('depth=2/3（仅 header、无 options）都必须提醒', counts, [1, 1])
  }

  // ── 13c4. ★ resume 加深层数：header=1 但 options=2（也必须提醒）──────
  // 旧规则下这是「要消掉的噪音」；2026-12-15 新需求明确要**所有 agent**都注入，
  // 所以 resume 子代理同样必须收到提醒。
  {
    const h = makeHarness()
    const ag = {
      id: 'resumed-deep',
      steer: (msg) => { h.steered.push(msg); return msg },
      session: { header: { id: 'sess-rd', origin: 'subagent', delegationDepth: 1 } },
      options: { subagentDepth: 2 },
    }
    gate.apply(h.ctx, { logFile: '' })
    await emit(h.ctx, 'tools/post-execute', writeExec(ag, 'a.ts', 'x'), { isError: false }, async () => ({}))
    await emit(h.ctx, 'agent/turn-stopping', { agent: ag, turn: 1 })
    check('resume 加深（header=1 + options=2）也提醒', h.steered.length, 1)
  }

  // ── 派发/落盘相关的用例已随「只提醒」契约删除（2026-11-12）──────────
  // 13c5/13c6/13c7/13c8/13c9/13c10/13c11/13c12 测的都是「插件自己派发
  // 审查子代理」这条已废除的路径（派发→下一轮注入、熔断、旧 start 降级、
  // 完成即注入、结论落盘、重启恢复、中止守卫）。它们现在全部无法成立，
  // 保留只会变成「删了代码但断言还在绿」的假象。
  // ── 13d. 同一轮的多次改动合成一条提醒（不是每次工具调用都提醒）────
  {
    const h = makeHarness()
    gate.apply(h.ctx, { logFile: '' })
    for (const f of ['a.ts', 'b.js', 'c.py']) {
      await emit(h.ctx, 'tools/post-execute', writeExec(h.agent, f, 'x'), { isError: false }, async () => ({}))
    }
    await emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 })
    check('多文件仍只发一条提醒', h.steered.length, 1)
    const t = textOf(h)
    for (const f of ['a.ts', 'b.js', 'c.py']) check('提醒含 ' + f, t.includes(f), true)
    check('提醒里写了总数 3', t.includes('3 处'), true)
  }

  // ── 13e. 批次用后即清：下一轮不重复提醒上一轮的改动 ───────────────
  {
    const h = makeHarness()
    gate.apply(h.ctx, { logFile: '' })
    await emit(h.ctx, 'tools/post-execute', writeExec(h.agent, 'a.ts', 'x'), { isError: false }, async () => ({}))
    await emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 })
    await emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 2 })
    check('第二轮没有新改动 → 不重复提醒', h.steered.length, 1)
  }

  // ── 13f. 工具报错不记录（失败路径不提醒）──────────────────────────
  {
    const h = makeHarness()
    gate.apply(h.ctx, { logFile: '' })
    await emit(h.ctx, 'tools/post-execute', writeExec(h.agent, 'a.ts', 'x'), { isError: true }, async () => ({}))
    await emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 })
    check('工具失败：不提醒', h.steered.length, 0)
  }

  // ── 13g. enabled=false → 完全不动 ──────────────────────────────────
  {
    const h = makeHarness()
    gate.apply(h.ctx, { enabled: false, logFile: '' })
    check('disabled 时不注册任何钩子', h.ctx.handlers.size, 0)
  }

  // ── 13h. 用户按了 Stop（signal aborted）→ 不提醒 ──────────────────
  // abort 之后 steer 会被改投到 next-turn 并 latch wake，
  // kick() 的 finally 再 wakeDriver() → 凭空多出一轮，内容只有这条提醒。
  {
    const h = makeHarness()
    gate.apply(h.ctx, { logFile: '' })
    await emit(h.ctx, 'tools/post-execute', writeExec(h.agent, 'a.ts', 'x'), { isError: false }, async () => ({}))
    const ac = new AbortController()
    ac.abort()
    await emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1, signal: ac.signal })
    check('aborted 后不提醒', h.steered.length, 0)
  }

  // ── 派发/落盘相关的用例已随「只提醒」契约删除（2026-11-12）──────────
  // 13c5/13c6/13c7/13c8/13c9/13c10/13c11/13c12 测的都是「插件自己派发
  // 审查子代理」这条已废除的路径（派发→下一轮注入、熔断、旧 start 降级、
  // 完成即注入、结论落盘、重启恢复、中止守卫）。它们现在全部无法成立，
  // 保留只会变成「删了代码但断言还在绿」的假象。
  // ── 13i. 同一个 turn 内提醒次数有上限（防 steer 自循环）────────────
  // steer 会让本轮多跑一个 step；那个 step 若又改文件，turn-stopping 会再进来。
  // 主模型持续要求审查时就是无限环 —— 用户看到"这一轮永远不结束"。
  {
    const h = makeHarness()
    gate.apply(h.ctx, { maxReviewsPerTurn: 2, logFile: '' })
    for (let step = 1; step <= 6; step += 1) {
      await emit(h.ctx, 'tools/post-execute', writeExec(h.agent, 'a.ts', 'x'), { isError: false }, async () => ({}))
      await emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 7 })
    }
    check('同一 turn 内最多提醒 maxReviewsPerTurn 次', noticeCount(h), 2)
  }

  // 不同 turn 各自有额度
  {
    const h = makeHarness()
    gate.apply(h.ctx, { maxReviewsPerTurn: 2, logFile: '' })
    for (const turn of [1, 2, 3]) {
      await emit(h.ctx, 'tools/post-execute', writeExec(h.agent, 'a.ts', 'x'), { isError: false }, async () => ({}))
      await emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn })
    }
    check('不同 turn 各自有额度', noticeCount(h), 3)
  }

  // ── 13j. 只读 shell 命令 → 不提醒 ─────────────────────────────────
  {
    const h = makeHarness()
    gate.apply(h.ctx, { logFile: '' })
    for (const cmd of ['git status', 'ls -la', 'Get-Content a.ts']) {
      await emit(h.ctx, 'tools/post-execute', {
        name: 'pwsh', agent: h.agent, arguments: { command: cmd },
      }, { isError: false }, async () => ({}))
    }
    await emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 })
    check('只读命令：不提醒', h.steered.length, 0)
  }

  // ── 13k. 非 git 目录的 shell 写入 → 提醒里标"命令已执行"───────────
  // 非 git 工作区是常见主路径。判不到具体文件时，
  // 至少要告诉主模型"有一条写命令被执行过"，否则它无从判断要不要审。
  {
    const h = makeHarness()
    gate.apply(h.ctx, { logFile: '' })
    await emit(h.ctx, 'tools/post-execute', {
      name: 'pwsh', agent: h.agent, arguments: { command: 'Set-Content -Path a.ts -Value "x"' },
    }, { isError: false }, async () => ({}))
    await emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 })
    check('shell 写入仍发提醒', h.steered.length, 1)
    const t = textOf(h)
    check('提醒里标了命令已执行', t.includes('命令已执行'), true)
  }

  // ── 13l. 多文件超过 maxFiles 时声明"还有 N 项"──────────────────────
  {
    const h = makeHarness()
    gate.apply(h.ctx, { maxFiles: 2, logFile: '' })
    for (const f of ['a.ts', 'b.ts', 'c.ts', 'd.ts']) {
      await emit(h.ctx, 'tools/post-execute', writeExec(h.agent, f, 'x'), { isError: false }, async () => ({}))
    }
    await emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 })
    const t = textOf(h)
    check('提醒声明总数 4', t.includes('4 处'), true)
    check('提醒声明还有 2 项未列出', t.includes('还有 2 项'), true)
  }

  // ── 13m. 提醒消息本身是合法 UserMessage ───────────────────────────
  // `lacks an identified message` 是真实事故：缺 id 的 UserMessage 会让
  // 下一次会话加载直接炸掉 42MB 的会话文件。
  {
    const h = makeHarness()
    gate.apply(h.ctx, { logFile: '' })
    await emit(h.ctx, 'tools/post-execute', writeExec(h.agent, 'a.ts', 'x'), { isError: false }, async () => ({}))
    await emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 })
    // 默认值要带 `content: []`：下面 :623 会取 `m.content[0]`，
    // 只保证 `m` 非 undefined 不够 —— `m.content` 仍可能 undefined。
    const m = (h.steered && h.steered[0]) || { content: [] }
    check('提醒消息有 id', typeof m.id === 'string' && m.id.length > 0, true)
    check('提醒消息 role=user', m.role, 'user')
    check('提醒消息 content 是数组', Array.isArray(m.content), true)
    check('提醒消息有 source', !!m.source, true)
    // 深冻结是宿主的入站契约：`inbox.ts` 在 source.kind 非空时直接短路返回、
    // 不帮忙 freeze，`interception.spec.ts` 断言 message/content/source 全 isFrozen。
    // 只断言四个字段存在是不够的 —— 那正是这条契约被绕过的地方。
    check('提醒消息已冻结', Object.isFrozen(m), true)
    check('提醒消息 content 已冻结', Object.isFrozen(m.content), true)
    // ⚠️ 不能直接 `Object.isFrozen(m.content[0])`：元素不存在时它是 undefined，
    // 而 `Object.isFrozen(undefined) === true`（ES2015+）—— 那会变成一条
    // **永远不可能失败**的空断言（审查 medium M1）。
    const _c0 = m.content && m.content[0]
    check('提醒消息 content[0] 存在', !!_c0 && typeof _c0 === 'object', true)
    check('提醒消息 content[0] 已冻结', !!_c0 && Object.isFrozen(_c0), true)
    check('提醒消息 source 已冻结', Object.isFrozen(m.source), true)
  }

  // ── 子测试必须被**跑到**，否则等于不存在 ──────────────────────────────
  // 审查 grep 全包确认过：`verify-delimiter.cjs` 之前唯一被引用的地方只是一句注释，
  // 没有任何 runner 会执行它 —— "没被跑到的测试等于没有"。
  // 这里用 require 在**同进程**执行（不用 spawnSync：受限沙箱下 child_process 的
  // 管道 stdio 会 EPERM，require 没有这个约束）。它自带 assert，失败会抛 →
  // 转成一条失败项，不污染主计数。
  try {
    const origLog = console.log
    const captured = []
    console.log = (...a) => captured.push(a.join(' '))
    try {
      require('./verify-delimiter.cjs')
    } finally {
      console.log = origLog
    }
    check('子测试 verify-delimiter 通过（定界符 / 大文件判据）', true, true)
    if (process.env.PRINT_NOTICE) {
      console.log('\n───── verify-delimiter 输出 ─────')
      console.log(captured.join('\n'))
    }
  } catch (e) {
    check('子测试 verify-delimiter 通过（定界符 / 大文件判据）', false, true)
    console.error('verify-delimiter 失败：' + (e && e.message ? e.message : e))
  }

  // ── 本轮留意：系统经验（meta_experience）+ 模型常犯错误（MISTAKES.md）联动 ──
  //
  // 2026-12-15 用户新需求：注入**实质摘要**（不是只条数）、可刷新、同一块「本轮留意」
  // 下同样的 N 与标签；文件改动后下次注入就变；读不到不崩（省略对应段）。
  try {
    const os = require('node:os')
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'review-on-turn-attn-'))
    const mistakesFile = path.join(tmp, 'MISTAKES.md')
    const libRoot = path.join(tmp, 'lingshu-data')
    const nodeDir = path.join(libRoot, 'knowledge', 'orphan')
    fs.mkdirSync(nodeDir, { recursive: true })
    const writeMistakes = (entries) => {
      fs.writeFileSync(mistakesFile, entries.map((e) =>
        '### ' + e.title + '\n- **现象**：' + e.body + '\n').join('\n'), 'utf8')
    }
    const writeNode = (id, title, cond, created) => {
      const rel = 'knowledge/orphan/' + id + '.md'
      fs.writeFileSync(path.join(libRoot, rel),
        '---\nid: ' + id + '\ntags: ["meta_experience"]\n---\n'
        + '# 功能名：' + title + '\n# 生效条件：' + cond + '\n', 'utf8')
      return { path: rel, tags: ['meta_experience'], created_at: created }
    }
    try {
      // fixture：7 条常犯错误 + 7 条系统经验（最新 5 条应注入，最旧 2 条不进）
      writeMistakes(Array.from({ length: 7 }, (_, i) => ({
        title: 'M-2026120' + (i + 1) + '-0' + (i + 1) + ' · 常犯错标题' + (i + 1),
        body: '常犯错现象' + (i + 1),
      })))
      const nodes = {}
      for (let i = 1; i <= 7; i++) {
        nodes['me' + i] = writeNode('me' + i, '系统经验标题' + i,
          '经验生效条件' + i, 1700000000 + i)
      }
      nodes['other'] = writeNode('other', '非元经验标题', 'x', 1700009999)
      nodes['other'].tags = ['knowledge']
      fs.writeFileSync(path.join(libRoot, '_index.json'),
        JSON.stringify({ nodes }), 'utf8')
      const cfg = { mistakesPath: mistakesFile, metaExperienceRoot: libRoot }
      gate.resetAttentionCaches()
      const hint = gate.metaExperienceHint(cfg)
      check('提示有「本轮留意」联动块', hint.includes('本轮留意'), true)
      check('两段都有标签（常犯错误 / 系统经验）',
        hint.includes('常犯错误') && hint.includes('系统经验'), true)
      check('含 MISTAKES 实质摘要（不是只有条数）',
        hint.includes('常犯错标题7') && hint.includes('常犯错现象7'), true)
      check('含系统经验实质摘要',
        hint.includes('系统经验标题7') && hint.includes('经验生效条件7'), true)
      check('MISTAKES 只取最近 N 条（最新在、最旧不在）',
        hint.includes('常犯错标题3') && !hint.includes('常犯错标题1'), true)
      check('系统经验只取最近 N 条（最新在、最旧不在）',
        hint.includes('系统经验标题3') && !hint.includes('系统经验标题1'), true)
      check('非 meta_experience 节点不注入', hint.includes('非元经验标题'), false)
      check('仍保留可查条数与 query 用法（不承诺按标签查）',
        hint.includes('可查的元经验') && hint.includes('7') && hint.includes('cg(op=read')
        && !hint.includes('meta_experience 标签'), true)
      const ms = gate.summarizeMistakes(cfg, gate.ATTENTION_LIMIT)
      const es = gate.summarizeMetaExperience(cfg, gate.ATTENTION_LIMIT)
      check('MISTAKES 摘要段 ≤ MISTAKES_MAX_BYTES 字节',
        Buffer.byteLength(ms.text, 'utf8') <= gate.MISTAKES_MAX_BYTES, true)
      check('系统经验摘要段 ≤ EXPERIENCE_MAX_BYTES 字节',
        Buffer.byteLength(es.text, 'utf8') <= gate.EXPERIENCE_MAX_BYTES, true)
      check('同样的 N（两段条数 = ATTENTION_LIMIT）',
        ms.entries.length === gate.ATTENTION_LIMIT
        && es.entries.length === gate.ATTENTION_LIMIT, true)

      // 可刷新：改 MISTAKES 文件 → 下次注入变
      writeMistakes(Array.from({ length: 8 }, (_, i) => ({
        title: 'M-2026121' + (i + 1) + '-0' + (i + 1) + ' · 新常犯错' + (i + 1),
        body: '新现象' + (i + 1),
      })))
      const hint2 = gate.metaExperienceHint(cfg)
      check('改 MISTAKES 后下次注入变（可刷新）',
        hint2.includes('新常犯错8') && !hint.includes('新常犯错8'), true)

      // 可刷新：改节点正文（索引不变）→ 下次注入变
      writeNode('me7', '刷新后的系统经验标题', '刷新后的条件', 1700000007)
      const hint3 = gate.metaExperienceHint(cfg)
      check('改经验节点正文后下次注入变',
        hint3.includes('刷新后的系统经验标题') && !hint2.includes('刷新后的系统经验标题'), true)

      // 可刷新：改 _index.json（新增节点）→ mtime/size 失效，下次注入变
      nodes['me8'] = writeNode('me8', '新增系统经验标题8', '新增条件8', 1700000099)
      fs.writeFileSync(path.join(libRoot, '_index.json'),
        JSON.stringify({ nodes, padding: 'x'.repeat(32) }), 'utf8')
      const hint4 = gate.metaExperienceHint(cfg)
      check('改 _index 后下次注入变（mtime/size 失效）',
        hint4.includes('新增系统经验标题8'), true)

      // 缓存：文件不变时连续注入不重复 parse _index.json
      const origRead = fs.readFileSync
      let indexReads = 0
      fs.readFileSync = function (file, ...args) {
        if (String(file).endsWith('_index.json')) indexReads += 1
        return origRead.call(fs, file, ...args)
      }
      try {
        gate.resetAttentionCaches()
        gate.metaExperienceHint(cfg)
        const first = indexReads
        gate.metaExperienceHint(cfg)
        const second = indexReads
        fs.writeFileSync(path.join(libRoot, '_index.json'),
          JSON.stringify({ nodes, padding: 'y'.repeat(64) }), 'utf8')
        gate.metaExperienceHint(cfg)
        const third = indexReads
        check('不变文件走缓存（index 只 parse 一次）；改了立即失效',
          first === 1 && second === 1 && third === 2,
          'reads=' + [first, second, third].join('/'))
      } finally {
        fs.readFileSync = origRead
      }

      // 失败降级：任一方读不到都不崩；两方都读不到才返回空串
      check('两处读不到 ⇒ 空串（不崩）',
        gate.metaExperienceHint({
          mistakesPath: path.join(tmp, 'missing.md'),
          metaExperienceRoot: path.join(tmp, 'missing-root'),
        }), '')
      const onlyExp = gate.metaExperienceHint({
        mistakesPath: path.join(tmp, 'missing.md'), metaExperienceRoot: libRoot })
      check('MISTAKES 读不到 ⇒ 仍输出系统经验、不崩',
        onlyExp.includes('系统经验') && !onlyExp.includes('常犯错误'), true)
      const onlyMistakes = gate.metaExperienceHint({
        mistakesPath: mistakesFile, metaExperienceRoot: path.join(tmp, 'missing-root') })
      check('_index 读不到 ⇒ 仍输出常犯错误、不崩',
        onlyMistakes.includes('常犯错误') && !onlyMistakes.includes('系统经验'), true)

      // 端到端：提醒文案里真的带上了两段摘要
      const h = makeHarness()
      gate.apply(h.ctx, {
        logFile: '', mistakesPath: mistakesFile, metaExperienceRoot: libRoot,
      })
      await emit(h.ctx, 'tools/post-execute', writeExec(h.agent, 'a.ts', 'x'),
        { isError: false }, async () => ({}))
      await emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 })
      const noticeText = textOf(h)
      check('审查待办文案里含本轮留意（常犯错误 + 系统经验摘要）',
        noticeText.includes('本轮留意') && noticeText.includes('新常犯错8')
        && noticeText.includes('新增系统经验标题8'), true)
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  } catch (e) {
    check('本轮留意联动（前置）', false, true)
  }

  // ── README 断言数自检（2026-11-12）──────────────────────────────────
  //
  // 为什么要有这一条：审查抓到过两次「README 声称 145 条 / 143 条，实际不是」。
  // 两次都是用**一次性临时脚本**去核对 —— 而其中一次那个脚本的检查行是
  // `(() => { const m = ...; return true })()`，**无条件 true、永远不会 FAIL**。
  // 也就是"核对文档"这件事本身没有测试覆盖，靠人肉对数字，对错了也没信号。
  //
  // 所以把这条检查搬进套件本体：README 里的「N 条断言」必须等于本次实际通过数。
  // 文档漂移从此是**红灯**，不是一句"我记得改过"。
  //
  // ⚠️ 它不参与 pass 计数（否则数字会自我指涉）；只在不一致时记一条失败项。
  //
  // ⚠️ 比对的是 **pass + fail（断言总数）**，不是 pass（审查 2026-11-12 low）：
  // 用 pass 比对时，任一真实用例失败会让 pass 少 1，于是自检**连带伪造**一条
  // 「README 不一致」的假红——红/绿结论虽不变，但失败列表里多出一条指错方向的行。
  // 总数是固定的：用例失败只是把它从 pass 搬到 fail，总数不动，自检不会误报；
  // 只有**增删用例却没改 README** 才会让总数变，那正是应该红的时候。
  //
  // ⚠️ 读哪个 README 可由 `REVIEW_ON_TURN_README` 指定（默认同目录）：
  // 让"漂移验证"可以在**副本**上做，不必改工作区里的真实文件
  // —— 早先为验证这条自检，我三次直接改写工作区 README，全靠 try/finally 还原，
  // 一次还原写漏就是脏文档。有了这个环境变量，那种风险根本不必存在。
  const TOTAL = pass + fail
  try {
    const readmePath = process.env.REVIEW_ON_TURN_README
      ? path.resolve(process.env.REVIEW_ON_TURN_README)
      : path.join(__dirname, 'README.md')
    const readme = fs.readFileSync(readmePath, 'utf8')
    // ⚠️ 用 matchAll + 「恰好一处」，而不是 match（2026-11-12 实测更正过一次归因）。
    //
    // 曾经的错误解释：以为旧 README 那第二处（「这 146 条全部跑在 mock 上」）
    // 是被 `match` 的「非全局只取第一处」漏掉的。**实测否定了这个解释**——
    // 那句写的是「条全部」，压根不匹配本条正则 `(\d+)\s*条断言`，
    // 所以它从来就没进过统计，改成 999 也不会红，与 match 是否全局无关。
    //（实测：该正则对「146 条断言」命中、对「这 146 条全部跑在 mock 上」不命中。）
    //
    // 这条自检真正保证的是：**「N 条断言」这一种措辞在 README 里恰好出现一次**，
    // 从而没有第二个位置可以各自漂移。它**不**覆盖叙述性写法（例如「另有 146 条…」），
    // 那些改掉不会红——这是保护范围的边界，不是缺陷。
    // 也不能把正则放宽成 `/(\d+)\s*条/`：README 里有「128 条全绿」这类历史数字。
    // 规则：0 处（无从比对）、多处（有第二处漂移点）、数字不符，三种都红。
    const claims = [...readme.matchAll(/(\d+)\s*条断言/g)]
    if (claims.length === 0) {
      check('README 声明了「N 条断言」（否则本自检无从比对）', false, true)
    } else if (claims.length > 1) {
      const nums = claims.map((m) => m[1]).join(' / ')
      check('README 只声明一处「N 条断言」（实际 ' + claims.length + ' 处：' + nums + '）', false, true)
    } else {
      const claimed = Number(claims[0][1])
      if (claimed !== TOTAL) {
        check('README 断言数与实际一致（声称 ' + claimed + ' / 实际 ' + TOTAL + '）', false, true)
      }
    }
  } catch (e) {
    check('README 可读（断言数自检的前置）', false, true)
  }

  // ── 输出 ───────────────────────────────────────────────────────────
  //
  // ⚠️ 程序化调用的判读约定（2026-11-12，审查抓到的一次真实误判）：
  // 失败明细与 FAILED 行都走 **stderr**（console.error），stdout 只有一行 ALL PASS。
  // 曾有验证脚本只捕获 `e.stdout`，于是「自检被证伪」和「套件根本没跑起来」
  // 打印出来**一模一样**（都是空的「红 | 」），证据链等于没内容。
  // 正确的判读要三件事一起看：**退出码**（0 绿 / 1 红）+ stderr 有「✗ ...」明细 +
  // stdout 有 ALL PASS。只看其一会误判——所以下面在失败时也往 stdout 写一行
  // 机器可读的结论，让「只读 stdout」的调用方至少能区分红绿，不至于把
  // "没跑起来"和"跑了但红了"混为一谈。
  if (fail > 0) {
    console.error('\n失败项：')
    for (const f of failures) console.error('  ✗ ' + f)
    console.error('\nFAILED 通过 ' + pass + ' / 失败 ' + fail)
    console.log('FAILED 通过 ' + pass + ' / 失败 ' + fail)
    process.exit(1)
  }
  console.log('ALL PASS 通过 ' + pass + ' / 失败 0')
}

main().catch((e) => {
  console.error('套件本身抛错：' + (e && e.stack ? e.stack : e))
  process.exit(1)
})
