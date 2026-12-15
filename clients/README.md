# 从其他客户端连接 Relay Workers

主端原有的 `relay-workers-v2` 插件、工作台和终端照常使用。这里提供一个可选的本机入口 `relay-restricted`，用于共享**指定的公开文字任务**。所有入口复用同一个本机用户的任务库。演练和正式模式分库存放。

## 先试离线示例

需要 Node.js 24 以上。在解压根目录用 PowerShell 7 运行。请把策略副本放在只有本人能修改的本地目录。不要把策略文件放入共享项目、插件缓存或交给调用方维护。

~~~powershell
$Client = (Resolve-Path .\plugins\relay-workers\client.mjs).Path
$Policy = Join-Path $env:LOCALAPPDATA 'relay-demo-policy.json'
if (Test-Path -LiteralPath $Policy) { throw '已有策略，请先核对内容，避免覆盖' }
Copy-Item -LiteralPath .\clients\policy.example.json -Destination $Policy
node $Client config agy $Policy
~~~

最后一行只输出配置片段。核对可执行文件、参数、模式和工具后，再决定是否把相应小节加入客户端。路径含空格或中文时请保留完整参数数组。移动安装目录、更新工具列表或切换模式后须重新生成片段。

无需安装 agy 就能从本机命令行先试派单。用样例中唯一开放新建的 `codex` 入口。

~~~powershell
$Op = [guid]::NewGuid().ToString()
$Request = @{task='合计 5 和 7'; operation_id=$Op; expected_version=0} | ConvertTo-Json -Compress
$Reply = $Request | node $Client call codex demo $Policy worker_spawn
if ($LASTEXITCODE -ne 0) { throw '请核对回执，保留原操作编号和参数' }
$Job = $Reply | ConvertFrom-Json
$Job | Format-List
~~~

1. 双击解压包里的「本地演练.cmd」，按 `job_id` 核对任务并确认启动。演练使用本地统计规则，预期合计 12。
2. 本人在策略的 `entries.agy.jobs` 数组加入这一个任务编号，保留双引号。默认仅共享状态和事件。另开 `worker_result` 权限后可查看答复正文。修改工具列表后重新生成客户端配置。
3. 执行下列命令模拟经 agy 入口查询。接入真实客户端时，在该客户端调用对应 MCP 工具。下次续读把 `after_event` 改为上一次回应的 `last_event`。

~~~powershell
@{job_id=$Job.job_id; after_event=0} | ConvertTo-Json -Compress |
  node $Client call agy demo $Policy worker_events
~~~

撤销共享时，在原策略中移除该任务的授权。要连创建者一起禁用，请在相应入口的 `blocked_jobs` 数组列明编号。也可以移除该入口或将其 `tools` 设为 `[]`。已经提交的内容和已读答复无法撤回。

## 各客户端配置

以下格式按 2026-12-15 查阅的资料核对。使用 `node $Client config <入口> $Policy` 生成。仅合并新增小节，保留原有配置。同名项已存在时先备份和核对。撤销后重启对应客户端，授权策略同时生效。

| 入口 | 使用生成的片段 | 撤销 |
|---|---|---|
| codex、codex-cli | 在各自 Codex 配置目录的 `config.toml` 合并 `[mcp_servers.relay-restricted]`。与 0.177.4 的 [配置架构](../codex-0.177.4.json) 对照。二者分属不同入口，同一配置中选一个 | 移除这一节 |
| claude-code | 在本地项目 `.mcp.json` 合并 `mcpServers.relay-restricted`，使用 [Claude Code stdio](https://code.claude.com/docs/en/mcp)。不要提交含本机路径的改动 | 移除该项 |
| deepseek | 保存为独立的 `relay.cordis.yml`，以 `dsh web --patch <绝对路径>` 选择。片段是兼容 YAML 1.2 的 JSON 列表，对照 [dsh-mcp-client 0.3.0-rc.2](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/mcp/mcp-client/README.zh.md) 和 [overlay 用法](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/docs/user/guide/mcp-memory.zh.md) | 下次启动不传此 patch |
| opencode | 在 `opencode.jsonc` 的 `mcp.servers` 合并 `relay-restricted`。使用 [OpenCode V2 格式](https://opencode.ai/docs/mcp-servers/)，命令和参数在同一数组 | 移除该项或加 `"disabled":true` |
| agy | 按 [Google Antigravity CLI](https://antigravity.google/docs/mcp/) 在工作区 `.agents/mcp_config.json` 或全局 `~/.gemini/config/mcp_config.json` 的 `mcpServers` 加入 `relay-restricted`。选一个范围。用 `agy mcp list` 和 `/mcp` 核对命令、工具及状态 | 从所选文件移除该项。全局配置可用 `agy mcp remove relay-restricted` |
| api | 本机 SDK 读出 JSON 的 `command` 和 `args` 后，以普通子进程运行 MCP stdio。也可以直接用下文的 Node API | 关闭进程或调用 `close()` |

安装这些片段不会切换 Relay 的模型站点。外部客户端自己使用的模型、同步和日志服务可能接收其看见的内容。未获授权时仅使用离线演练和合成数据，不向外部客户端开放实际资料。

## 本机 Node API

使用发布包内的 `client.mjs`。下例保存为解压根目录下的独立 `.mjs` 文件，调用时附上策略绝对路径和已授予 `api` 入口的任务编号。

~~~js
import { openRelayClient } from './plugins/relay-workers/client.mjs'
const [policy, job_id] = process.argv.slice(2)
const client = openRelayClient({policy, entry: 'api', mode: 'demo'})
try {
  const info = await client.call('worker_status', {job_id})
  const wait = await client.call('worker_wait', {
    job_id, after_event: info.event, seconds: 10
  }, {signal: AbortSignal.timeout(15000)})
  console.log(wait.status, wait.event, wait.timed_out)
} finally {
  await client.close()
}
~~~

也可用 `call <入口> <demo|live> <策略绝对路径> <工具名>` 读标准输入中的一个 UTF-8 JSON 对象，成功时标准输出为 JSON，失败时标准错误输出包含 `error.code` 和中文说明。MCP 使用同样的参数和错误码。调用工具前需完成 MCP 初始化。无需 HTTP 端口、额外凭据或 MCP 令牌。

## 工具范围和操作规则

| 工具 | 必传字段 | 行为 |
|---|---|---|
| worker_spawn | task、operation_id、expected_version 为 0 | 创建待本人确认的公开文字任务，限星驰 gpt-6.3-astra，禁用文件、命令、搜索和自动换站 |
| worker_status | job_id | 查状态、任务范围和 `event`，不返回答复正文 |
| worker_events | job_id、after_event | 从 0 或上次的 `last_event` 续读，单页最多 80 项，只含进度元数据 |
| worker_wait | job_id、after_event | 等待事件或终态。可选 `seconds` 取 1 到 45，默认 30。超时不取消任务 |
| worker_result | job_id | 查获准的文字结果。检查 `partial` 等状态后再审阅，切勿自动执行 |
| worker_message | job_id、message、operation_id、expected_version | 待确认时追加，运行中排队供本人核对。完成后的续作还需新建与读取结果权限，返回新任务编号，须本人确认 |
| worker_cancel | job_id、operation_id、expected_version | 取消未结束任务，不撤回已发材料 |

- 入口由启动参数和本机策略指定。MCP 自报名称不参与授权。回应的 `requested_by` 标识当前入口，`created_by` 标识同一策略下的创建入口。其他来源显示 `untracked`。任务编号仅在创建入口或手工列入 `jobs` 的入口有效。禁止名单优先。每次调用及返回时都会重新检查策略。
- 新操作用新的小写 UUID。提交前读取 `event` 并作为 `expected_version`。同一请求重试时保留入口、策略路径、编号和全部参数。跨入口接手先读状态和事件，禁止替原调用者重放。遇 `VERSION` 先查新事件。遇 `PENDING`、`UNAVAILABLE` 或中断先在工作台核对实际结果。已登记但无回执时不要换编号再次提交。恢复等待请用已确认的游标。
- 样例只有 `codex` 能新建和看答复。其他入口默认只可查指定任务的状态和事件，初始没有指定任务。本人按需增加工具。消息和取消权限同样适用于该入口获准的所有公开文字任务。请分别设置独立入口。禁止名单能明确停用创建者访问。
- 授权以本机用户和可信的启动配置为边界。能够自行运行本机程序、指定其他策略、改写配置或使用完整插件的程序仍拥有相应的本机权限。不要将这一入口作为对不可信本地程序的强隔离，不开放给远程用户。只有工作台或独立终端能够由本人确认和接管。
- `client-access.sqlite` 位于对应模式的本地数据目录，保存操作摘要、入口名、工具及关联的任务编号，不记录消息正文。操作与创建关系绑定规范化策略路径和模式。迁移、改名、删除索引或重用旧入口名可能改变历史操作关联。迁移前先停止新请求，核对回执，保留数据及策略原路径，勿重发旧操作。
- 要进入正式模式，先按 [安装说明](../README.md) 准备好实际运行环境。另建策略副本，明确将 `mode` 设为 `live`，重新生成片段。原有 `demo` 片段不会自动进入正式模式。真实执行仍需本人在工作台核对和确认。

本地测试覆盖配置解析、MCP 协议、跨入口授权和离线演练。模拟客户端能读取配置、发起请求和接收结果。第三方程序自身的界面、加载行为、账号、真实模型以及 Windows 与 WSL 部署仍需在目标环境验证。
