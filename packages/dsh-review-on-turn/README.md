# dsh-review-on-turn

在 **turn 结束**时，把「这一轮改了什么」交给主模型，由它决定要不要审查。

**插件只提醒，不执行审查，也不持有任何子代理生命周期。**

适用于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）的插件宿主。工作方式与所需宿主 API 见 [docs/COMPATIBILITY.md](./docs/COMPATIBILITY.md)。

## 安装

要求：Node.js >= 22；DSH 宿主提供 `tools/post-execute`、`agent/turn-stopping` 钩子与 `agent.steer` 能力。

在 DSH 的插件管理界面选择本地插件目录安装，或按你所用 profile 的本地插件配置把本目录（或其发布包）加入 profile，然后重启/刷新宿主。具体安装命令随 DSH 版本而异，本仓库不假设某个未经验证的 CLI 子命令。安装后无需额外依赖；包内只有 Node.js 内置模块。

## 它做什么（以及不做什么）

```text
一轮对话进行中
  tools/post-execute  →  只记录这一轮改了什么（热路径，不读文件内容、不审查）
一轮要结束
  agent/turn-stopping  →
     ├─ 这一轮没改代码        → 静默放行（零开销，连提醒都不发）
     ├─ 只改了文档/数据       → 静默放行
     └─ 改了代码              → agent.steer(一条提醒)
                                提醒 = 改了哪些文件 + 「要不要审由你判断；要审就自己起子代理」
                                → 这一轮多跑一个 step，由主模型自己判断
```

提醒示例：

```text
【审查待办】自上次提醒以来改动了 2 处代码相关对象：

- `src/app.ts`
- `src/app.ts`（第 2 处）

**要不要审，由你判断** —— 只改注释/格式、或改动明显无风险时可以跳过，跳过就不必做任何事。
**要审就自己起子代理**（subagent / subagent_fork），不要只说「我会审」而不动手；
同一批改动尽量复用同一个审查会话，别每轮新建（新建的不记得上一轮审过什么）。
```

它不会：自动派发审查子代理、等待审查结论、替主模型判断「这次值不值得审」、修改或读取被改文件的内容。

## 配置

```yaml
dsh-review-on-turn:
  enabled: true                 # false = 不注册任何钩子
  maxReviewsPerTurn: 2          # 同一个 turn 最多提醒几次（防 steer 自循环）
  maxFiles: 30                  # 提醒里最多列多少项
  maxDepth: 4                   # 目录展开深度上限
  logFile: ''                   # 非空则把日志追加到这个文件
  debugLog: false               # 额外的诊断日志
```

| 配置 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 设为 `false` 直接返回，不注册钩子 |
| `maxReviewsPerTurn` | `2` | 正整数；同一 turn 的提醒上限，达到后不再 steer（换 turn 重新计数） |
| `maxFiles` | `30` | 正整数；提醒清单最多列出多少项，超出部分给条数 |
| `maxDepth` | `4` | 正整数；shell 改动的目录展开深度上限 |
| `logFile` | `''` | 非空时按行追加日志；写失败不会影响提醒主流程 |
| `debugLog` | `false` | `true` 时输出额外诊断日志 |

### 可选：本轮留意（常犯错误 / 经验提示）

仅当配置了下列路径且对应文件可读时，提醒里会额外出现「**本轮留意**」块；**默认不启用**，缺失或读取失败时静默省略该段，不影响主提醒，也不会报错：

| 配置 | 默认 | 说明 |
|---|---|---|
| `mistakesPath` | 未设置时推导（见下） | 一个 Markdown 缺陷/教训台账（`##`/`###` 条目，最新在末尾）；缺失或不可读则省略「常犯错误」段 |
| `projectDir` | 插件目录上两级 | 推导缺省 `mistakesPath` 的基准目录 |
| `metaExperienceRoot` | `''`（关闭） | 经验库根目录：读取其 `_index.json` 中 tags 含 `meta_experience` 的节点摘要；空/缺失/解析失败则省略「系统经验」段 |
| `attentionLimit` | `5` | 两段各取最近多少条 |
| `mistakesTtlMs` | `60000` | 台账缓存 TTL（文件 mtime/size/ctime 变化会立即失效） |
| `metaExperienceTtlMs` | `60000` | 经验索引缓存 TTL（同样按 stat 失效） |

未设置 `mistakesPath` 时，默认路径为 `<projectDir>/packages/dsh-mistake-ledger/MISTAKES.md`（`projectDir` 未设置则为插件目录上两级）。在一般工作区中该文件通常不存在，此时安全检查失败并直接省略该段 —— 不需要创建它。

旧版派发配置 `provider` / `reviewTtlMs` / `reviewTimeoutMs` / `maxFileBytes` / `reviewerPrompt` 仍可被读取视为兼容，但**没有任何运行时效果**，建议从配置中删去。

## 为什么这样设计：真实历史与取舍

### 从「工具调用时自动审」到「turn 末提醒」

最早的版本在每个 `tools/post-execute` 后启动审查。实测 240 次审查中有 97 次（约 40%）结论是 `no_code` —— 一次工具调用粒度太细，一轮改 5 个文件会起 5 次审查，而人只关心「这一轮改对没有」。把触发点上移到 `agent/turn-stopping` 后，一轮结束时统一结算，没改代码就零开销放行。

### 为什么最终「只提醒，不派发」

中间版本尝试在 `turn-stopping` 里自动起子代理并等结论，暴露了三个问题：

- `turn-stopping` 是 await 的：审查多久用户就等多久（实测 26–180 秒）；
- 每轮新建子代理：reviewer 不记得上一轮审过什么；
- 插件替主模型做了「要不要审、审到什么程度」的判断。

查过宿主 API 后确认**做不到「投递一条消息并同步拿回复」**：`startContinuable` 只返回 `{childId, messageId}`，`sendMessage` 只返回 `MessageId`，`SubagentRuntime.prompt` 也只有回执 id。想在同步路径上用 `session/event` 配对，出错时会把上一轮结论当成本轮送达，比不复用更糟。因此最终删除了整个派发路径：插件不再持有子代理生命周期，只发一条提醒，把决定权交回主模型。

这个取舍换来的：用户等待从「审查多久等多久」变为 0；是否常驻 reviewer 由主模型决定；插件不持有子代理。代价：**插件不再保证一定会审**，只保证「改了什么」一定会告诉主模型。

### 送达通道：`agent.steer`

在 `agent/turn-stopping` 里通过 `agent.steer(message)` 注入一条用户消息，宿主在本轮结束时若发现 inbox 有新消息就不会 break，从而多跑一个 step 让主模型读到提醒。

`makeUserMessage` 必须带 `id` / `role` / `content` / `source` 四个字段并冻结；缺 `id` 时宿主可能不立刻报错，但下次加载该会话会失败（历史上曾因此损坏过会话文件）。提醒正文的措辞也被多轮真实使用校正过：明确说「由你判断」「要审就自己起子代理」，不再写「不需要你再转给常驻 reviewer」或「不派发就不必做任何事」——那会让模型在派发路径失效时也不动手，净效果是「只提醒、没审查」。

### 防自循环：`maxReviewsPerTurn`

`steer` 让本轮多跑一个 step；这个新 step 若又改了文件，下一次 `turn-stopping` 会再次提醒。计数必须挂在 `agentKey + turn` 上而不是改动批次上：批次在结算时先被清空，steer 出来的 step 会重建一个计数为 0 的新批次，上限将永远不触发。同一 turn 的所有 step 共享额度，换 turn 才换额度。

### 验证的教训

- 一个会接受任意 provider 名的假宿主，曾让「provider 名写错」的问题长期全绿：**mock 的形状必须是真实契约的形状**；
- 没有超时观测的异步派发，坏掉后很久无人知道；
- 给提醒示例预写带引号的载荷（`message:"<代码原文>"`）会诱导模型产出语法坏掉的调用；改为占位符并提示按参数正常转义（`verify-delimiter.cjs` 固化了这一点）；
- 文档里的断言数字曾经漂移，现在 `verify.cjs` 会在 README 中声明数字与实际断言总数不一致时变红；
- 测试只跑在 mock/纯函数与静态文件上，**不依赖真实子代理行为**；唯一测不到的是「模型收到提醒后是否真的会去审」——那是模型行为，需要真实使用观察。

## 文件过滤规则

不是所有改动都送审：**代码审，数据/文档/二进制不审**（但配置与契约文件例外）。判定顺序（`isReviewable`）：

1. 路径片段白名单强制送审：`/.agent-presets/`、`/.dsh/rules/`、`/.dsh/profiles/`（匹配前统一斜杠并补前导 `/`，兼容相对路径与 Windows 反斜杠）；
2. 生成物/缓存/依赖目录不送审：`/.debug/`、`/build-cache/`、`/node_modules/`、`/.git/`、`/.cache/`、`/__pycache__/`、`/coverage/`、`/.review-*`；
3. 文件名白名单强制送审：`package.json`、`tsconfig.json`、`Cargo.lock`、各类 lockfile、`AGENTS.md`/`README.md` 等契约文件；
4. `.json/.toml/.yaml/.yml` 且名字含 `config|settings|tsconfig|jsconfig|eslint|prettier|babel|manifest|openapi` 的配置文件送审；
5. 其余按后缀：文档（`.md/.txt` 等）、数据（`.json/.csv` 等）、二进制/模型/包不审；无后缀文件（`Makefile`、`Dockerfile`）与源码送审；
6. **判据自身出错时一律返回 `true`（送审）**：宁可多审一次，也不因正则/路径问题静默关闭审查。

shell 类工具（`pwsh`/`shell`/`bash`/`run_code` 等）不解析具体改了哪个文件：仓库内以 git 变更（目录展开受 `maxDepth`/`maxFiles*4` 限制）补全；非 git 工作区或 git 无变化时，把命令本身作为 `(shell)` 条目交出。

## 已知限制（明确的「不做什么」）

| 不做 | 原因 |
|---|---|
| 自己派发 reviewer / 保证一定审查 | 设计契约就是「只提醒，由主模型判断」；早先派发版因宿主 API 缺少同步回执而失败 |
| 过滤「只改注释/空白」 | 注释写错也是真问题，且需要语义判断；这属于主模型的判断 |
| 解析 shell 命令精确改了哪些文件 | 解析必然出错；只做写嫌疑启发式 + git 变更兜底 |
| 处理 shell 里的裸写动词参数 | `grep -rn Set-Content ...`、`rg -n Remove-Item ...` 这类裸参数仍会被判成写操作（**多一条提醒、不漏审**）；彻底解决需要命令语义解析，超出正则可靠范围 |
| 在 `post-execute` 热路径跑 git diff | 同步热路径会被拉慢；git 查询只在 turn 末、且确有可疑 shell 写入时触发 |
| 在没有 `tools/post-execute` / `agent/turn-stopping` / `agent.steer` 的宿主上工作 | 缺少钩子或 `steer` 时提醒无法送达；`ctx.logger` 是可选的 |
| 强制要求缺陷台账/经验库存在 | 「本轮留意」是可选集成；缺失、不可读、索引损坏时静默省略对应段，不影响主提醒 |
| 测试「模型收到提醒后是否真的去审查」 | 属模型行为，插件只保证送达；单测覆盖 mock/纯函数/静态检查 |

## 测试

```sh
node verify.cjs              # 171 条断言，ALL PASS
node verify-delimiter.cjs    # 提示词定界符方案对比，exit 0
```

- `verify.cjs` 覆盖：加载/导出自检、`makeUserMessage` 字段与冻结、`isReviewable` 过滤与相对路径、shell 写入启发式、`parseVerdict` 容错、提醒/诊断纯函数、mock 宿主端到端（无改动放行、只改文档放行、改代码只提醒且不派发子代理、批次用后即清、防自循环、turn 计数隔离、`enabled:false` 不注册钩子、可选留意块可刷新/降级）。
- README 中的断言声明与 `verify.cjs` 实际断言总数由套件自检：声明出现多于一处或数字不符都会失败。
- `verify-delimiter.cjs` 不改文件，只读同目录 `index.js`，演示用占位符而非预写引号载荷来传递代码原文。
- 测试使用 mock 宿主与临时目录 fixture，不访问网络，不依赖真实子代理；本机当前实跑通过。

## 许可

[MIT](./LICENSE)
