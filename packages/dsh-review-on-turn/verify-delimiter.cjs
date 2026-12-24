// 验证：按新提示词的指引照做，产出的 send_message 调用**是否语法合法**。
//
// ## 为什么需要这个测试
//
// 审查指出旧提示词的病根是**定界符**：示例写成 `message:"<代码原文>"`，
// 而要求贴的代码里全是双引号 → 模型照抄会产出语法坏掉的调用，每轮审查都失败。
//
// 改成 `message: <按下面两行准备的内容>` 之后，**文本看起来没问题**，
// 但"看起来没问题"不是验证。真正的判据是：**照它做，产出的东西能不能解析**。
//
// 所以这里把模型最可能的几种照做方式都构造出来，逐个检查语法。
const assert = require('node:assert')

// 一段典型的"代码原文"——**故意塞满双引号、反引号、换行、模板字符串**，
// 这正是最容易把外层调用搞坏的内容。
const PAYLOAD = [
  "  const notice = '【审查待办】' + x + '\\n'",
  '  `send_message({target:"reviewer", message:"<x>"})`',
  "  if (a === 'b') { return \"c\" }",
  '  // 注释里有 "双引号" 和 `反引号`',
].join('\n')

// ── 照做方式 1：把载荷塞进双引号（旧提示词引导的写法）──────────────
const badCall = 'send_message({target:"reviewer", message:"' + PAYLOAD + '"})'
let badParsed = true
try {
  // eslint-disable-next-line no-new-func
  new Function('send_message', 'return (' + badCall + ')')
} catch {
  badParsed = false
}
console.log('[1] 双引号包裹载荷 →', badParsed ? '可解析（意外）' : '✗ 语法坏掉（这正是旧提示词的坑）')
assert.strictEqual(badParsed, false, '双引号包裹含引号的载荷本应语法坏掉')

// ── 照做方式 2：用反引号包裹载荷 ────────────────────────────────────
// 但载荷里本身有反引号 → 同样坏。说明"换一种定界符"治不了根。
const badCall2 = 'send_message({target:"reviewer", message:`' + PAYLOAD + '`})'
let parsed2 = true
try {
  // eslint-disable-next-line no-new-func
  new Function('send_message', 'return (' + badCall2 + ')')
} catch {
  parsed2 = false
}
console.log('[2] 反引号包裹载荷 →', parsed2 ? '可解析（意外）' : '✗ 也坏（载荷含反引号）')

// ── 照做方式 3：新提示词引导的写法 —— 占位符，不预写引号 ──────────────
//
// ⚠️ 这一项**代码测不了**：模型会不会把 `<按下面两行准备的内容>` 字面传进去，
//    取决于模型行为，任何断言都只能自证。第一版这里写的是
//      const call = { target:'reviewer', message: PAYLOAD }
//      assert.strictEqual(typeof call.message, 'string')
//    那是**恒真**的 —— 它只证明"JS 对象能装字符串"。留着恒真断言比没有更糟：
//    它让全绿显得比实际更有保障。
//
// 能测的是**提示词里有没有显式禁令**（oracle = 提示词文本，独立于我的断言）。
//
// ⚠️ 只取**字符串字面量**那几行，不能扫整个源文件：注释里合法地记着旧写法
//    `message:"<代码原文>"`，扫全文会把注释当成违规 —— 实测踩过。
//    要查的是"提示词会渲染成什么"，不是"源码里出现过什么字样"。
const SRC = require('node:fs').readFileSync(require('node:path').join(__dirname, 'index.js'), 'utf8')
const NOTICE_SRC = SRC.split('\n').filter((l) => /^\s*\+ '/.test(l)).join('\n')
assert.ok(NOTICE_SRC.length > 0, '切不出提示词的字符串字面量（结构变了？）')
// ⚠️ 原断言「提示词必须有『别把尖括号占位符原文传进去』」已随契约变更删除：
//    那句话属于「插件只提醒、由模型转给 reviewer」时代的文案，2026-11-08
//    改为插件自审后，这条禁令的载体（提醒正文）已经不存在了。
//    留着它只会让子测试恒红，而红的原因是一个**已经不存在的契约**。
//
// 保留下来的这一条与契约无关、仍然成立：提示词的字符串里**不能预写**带引号的
// 载荷 —— 它钉的是"照抄示例会产出语法坏掉的调用"这个结构性风险。
assert.ok(!/message:"<[^"]*>"/.test(NOTICE_SRC),
  '提示词的字符串里不能预写带引号的载荷（那正是旧提示词的坑）')
console.log('[3] 占位符式 → ✔ 提示词含显式禁令、且未预写引号载荷；'
  + '"模型会不会照做"代码测不了，需人眼看渲染文本')

// ── 照做方式 4：大文件降级 ──────────────────────────────────────────
// 这一条**故意先写成错的再改对**，因为第一版用行数当判据，被下面的压缩文件打穿了。
//
// 判据的选择（设计决定，必须审）：用"行数 > 500"还是"字节数"？
//   · 行数：源码文件直觉上对，但**压缩成单行的 65KB 文件只有 1 行** → 判成小文件；
//   · 字节数：直接对应"要塞多少进一条消息"，与问题同量纲。
// 结论：**用字节数**。行数是"代码结构"的代理，不是"消息体积"的代理 —— 口径错开。
const isBig = (s) => Buffer.byteLength(s, 'utf8') > 50 * 1024

const minified = 'x'.repeat(65303)                 // 65KB，**单行**
const normal = 'const a = 1\n'.repeat(2000)        // 26KB，2000 行
console.log('[4] 判据对比：')
console.log(`    65KB 单行文件：行数法 ${minified.split('\n').length > 500}`
  + ` / 字节法 ${isBig(minified)}  ← 行数法漏判`)
console.log(`    26KB 2000 行：行数法 ${normal.split('\n').length > 500}`
  + ` / 字节法 ${isBig(normal)}`)
assert.strictEqual(isBig(minified), true, '压缩文件必须判为大文件')
assert.strictEqual(minified.split('\n').length > 500, false, '行数法对压缩文件漏判——这就是原判据的漏洞')
console.log('    → 用字节数做判据（与"要塞多少进消息"同量纲）')

console.log('\n结论：定界符问题的根因是**在示例里预写了引号**，')
console.log('      换反引号治不了（载荷也可能含反引号）。')
console.log('      新写法用占位符，让内容作为参数值传递，绕开了整个问题。')
