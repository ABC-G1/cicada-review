# Compatibility / 宿主接口要求

`dsh-review-on-turn` 是一个 CommonJS DSH 插件：`module.exports = { name, inject: [], apply(ctx, config) }`。它不注册工具、不依赖子代理服务、不访问网络；运行时只用 Node.js 内置模块。

## 必需宿主能力

### 1. 事件订阅：`ctx.on(event, handler)`

- `ctx.on` 必须可用，并在注册后返回一个释放函数（disposer）；插件不关心 disposer 的返回值，只依赖注册成功。
- 需要两个事件：

#### `tools/post-execute`

- 回调形态：`handler(exec, result, next)`。插件必须调用并返回 `next()`（包装/放行下游执行链）。
- 插件读取的字段：
  - `exec.agent`：当前 agent（为空则跳过记录）；
  - `exec.name`：工具名；改写类工具名（`write`、`edit`、`apply_patch` 等）直接记录文件与改动；shell/代码执行类（`pwsh`、`shell`、`bash`、`run_code`、`code`）只在命令疑似写操作时记录；
  - `exec.arguments`：写类工具的文件参数支持 `file_path | path | file | filename`，改动参数支持 `old_string | old_str | oldText | before` 与 `new_string | new_str | newText | content | text | after`；shell 类读取 `command | code | script | text`；
  - `result && result.isError === true` 时跳过记录。
- 插件不修改 `next()` 的返回值和异常；记录失败会被吞掉，不阻断工具调用链。

#### `agent/turn-stopping`

- 回调形态：`handler(payload)`，`payload` 至少包含 `{ agent, turn, signal? }`。
- `payload.agent.steer(message)`：同步注入一条用户消息；宿主需要在 dispatch 本钩子后再次检查 inbox，使本轮多跑一个 step，否则提醒不会被模型看到。
- `payload.signal?.aborted === true` 时插件直接跳过（不提醒、不跑 git、不消耗额度）。
- agent 取标识与工作目录：`agent.id`（退化到 `agent.session.id`，再退化 `'default'`）与 `agent.session.header.cwd`；同一 agent+turn 的计数需要 `payload.turn` 为有限数字（缺失时插件 fail-open，不设上限）。
- 插件在 `turn-stopping` 内通过 `agent.steer(makeUserMessage(...))` 送达提醒；`steer` 的同步异常会被捕获并仅写日志，不阻断 turn 结束。

### 2. 注入消息形状：`agent.steer(message)`

插件构造的 `message` 为合法 DSH `UserMessage` 并深冻结：

```js
{
  id: "<uuid>",
  role: "user",
  content: [{ type: "text", text: "...提醒正文..." }],
  source: { kind: "plugin", plugin: "dsh-review-on-turn", ... }
}
```

`id` / `role` / `content` / `source` 四字段缺一不可；宿主必须接受并持久化这种消息，否则会话重新加载时可能校验失败。

### 3. 可选宿主能力

- `ctx.logger(scope)`：返回带 `info` / `debug` / `warn` / `error` 方法的日志对象（或可调用函数）；缺失时插件退回 `console.error`。日志写入/异常永不影响提醒。
- `git` CLI：可选。当本轮有疑似写操作的 shell 工具时，turn 末尝试 `git rev-parse --show-toplevel` 与 `git status` 补全真实改动文件；非 git 工作区或 git 不可用/超时时，改为把 shell 命令本身作为 `(shell)` 条目交出，主提醒仍正常发出。
- 可选「本轮留意」文件：`mistakesPath`（Markdown 台账）与 `metaExperienceRoot`（`_index.json` 中 `tags` 含 `meta_experience` 的节点）。未配置/缺失/不可读/解析失败均静默省略对应段，不影响主提醒。

## 非必需 / 不依赖

- 不需要 `subagents` 服务、`startContinuable`、`sendMessage` 或任何子代理生命周期 API —— 插件只提醒，不派发审查。
- 不注册新工具，不读取/修改被改文件内容（可选留意块只读配置路径下的台账/索引；文件读取失败安全降级）。
- 无第三方 npm 依赖，无 postinstall 脚本，无网络访问。

## 版本

- 包声明：`engines.node >= 22`、`engines.dsh ^0.4.0-alpha.1`。
- 在两个宿主钩子的 mock 行为测试（`verify.cjs`）与真实 Node 22+ 环境通过；不同 DSH 版本若改变钩子名、payload 字段或 `agent.steer` 语义，需按上表重新验证。
