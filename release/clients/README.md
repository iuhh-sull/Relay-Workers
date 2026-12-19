# 从其他客户端连接 Relay Workers

主端原有的 `relay-workers-v2` 插件、工作台和终端照常使用。这里提供一个可选的本机入口 `relay-restricted`，用于共享指定的公开文字任务或在固定副本内派单。所有入口复用同一个本机用户的任务库。第三方客户端只能使用本人确认的范围。默认授权只共享公开文字。需要开发任务时可单独指定已脱敏的材料包和执行范围。

## 直接共享一个任务，无需编辑配置文件

在已核验的完整解压目录内使用 PowerShell 7 和 Node.js 24。要接手已有任务，请先从工作台复制一个公开、纯文字、无工具、禁用网络和切站的交互任务编号。这里以 agy 为例。

~~~powershell
$Client = (Resolve-Path .\plugins\relay-workers\client.mjs).Path
$JobId = Read-Host '请输入工作台任务编号'
$Options = @('prepare', 'agy', '--mode', 'live', '--job', $JobId, '--access', 'read')
node $Client @Options
~~~

预览会从本机任务读取站点、模型和范围，不创建授权文件，也不连接模型站点。核对入口、任务编号、站点、模型和可用工具后执行下列命令。确认时会重新核对并生成独立策略及启动配置，保存在本地 Relay 数据目录。无需编辑 JSON，无需将配置复制到原项目，也不会替你启动任何第三方程序。

~~~powershell
$Grant = node $Client @Options --confirm | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$Grant.matches_current) { throw '请核对任务编号、授权范围和本机路径' }
$Grant | Format-List
~~~

按下表选择需要的入口名称替换 `agy`。保留 `$Grant`，仅在本人允许的客户端中启动对应命令。可向该客户端提供 `$Grant.job_id`，让它用 `worker_status` 查看状态或用 `worker_events` 续读。多个入口需要分别准备授权。应用可能自行调用其模型或同步数据，使用前先确认外发范围。

| prepare 的入口 | 本次使用方式 |
|---|---|
| codex、codex-cli | `codex -c $Grant.override`。只对当前运行传入 MCP 配置。也可先用 `codex -c $Grant.override mcp get relay-restricted --json` 核对 |
| cursor | 查看 `$Grant.config` 生成的 `.cursor/mcp.json` 片段，将 `relay-restricted` 合入你选定范围的 MCP 配置。不要覆盖其他条目。 |
| claude-code | `claude --mcp-config $Grant.config`。放在命令末尾，按官方提示确认信任与权限 |
| deepseek | `dsh web --patch $Grant.config`。只检查组合后的配置可加 `--dump-config` |
| opencode | 使用下方一次性环境变量，`opencode mcp list` 可先验证连接 |
| agy | `agy --add-dir $Grant.workspace`，按工作区发现规则加载独立的 `.agents/mcp_config.json`，在会话的 `/mcp` 核对。加入的目录只有生成的配置，选择命令当前目录时也要注意授权范围 |
| api | 取 `$Grant.config` 内的 `command`、`args` 用 SDK 启动，或向下文 Node API 传入 `$Grant.policy`、`$Grant.entry` 和 `$Grant.mode` |

OpenCode 可对这次运行临时指定文件，保留先前的环境变量。

~~~powershell
$Previous = $env:OPENCODE_CONFIG
try {
    $env:OPENCODE_CONFIG = $Grant.config
    opencode mcp list
} finally {
    $env:OPENCODE_CONFIG = $Previous
}
~~~

需要进入界面时把上面 `opencode mcp list` 一行改为 `opencode`。外部客户端原有的工具权限独立生效。例如已有完整插件的主端仍保留完整权限。新入口仅限定通过 `relay-restricted` 发生的调用。

### 范围与撤销

| `--access` | 允许的操作 |
|---|---|
| status | 默认。仅查任务进度、增量事件和等待，不读答复正文 |
| inspect | 单独的只读检查范围。查指定任务的进度、用量、耗时、暂停和队列长度。不含答复正文或任何写权限 |
| read | 包含 status，可另读本任务的文字答复 |
| reply | 包含 read，可在待确认时补充，或在任务运行时排队，供本人核对 |
| manage | 包含 reply，可另取消此任务 |
| dispatch | 新建并管理本入口创建的文字或固定副本任务。与 `--job` 互斥，不能凭编号读其他入口的任务 |

## 授权一个入口创建任务

在「设置 → 站点与限额」选择已启用的交互站点。把 `my-provider` 和 `your-model-id` 替换为本机的站点编号和模型。若站点配置了允许模型列表，请使用列表中的模型，否则使用该站点的默认模型。

~~~powershell
$Client = (Resolve-Path .\plugins\relay-workers\client.mjs).Path
$Options = @('prepare', 'api', '--mode', 'live', '--access', 'dispatch',
             '--provider', 'my-provider', '--model', 'your-model-id')
node $Client @Options
~~~

本人核对预览后再确认。授权记录绑定站点、模型和目标指纹。站点地址或凭据槽改变时需要重新授权。派单参数由调用方提供正文、操作编号和初始版本，调用方不能指定其他站点、模型、执行工具、联网或自动切站。

~~~powershell
$Dispatch = node $Client @Options --confirm | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$Dispatch.matches_current) { throw '请核对授权范围' }
$Op = [guid]::NewGuid().ToString()
$Request = @{task='合计 5 和 7'; operation_id=$Op; expected_version=0} | ConvertTo-Json -Compress
$Reply = $Request | node $Client call api live $Dispatch.policy worker_spawn
if ($LASTEXITCODE -ne 0) { throw '请核对回执，保留原操作编号和参数' }
$Job = $Reply | ConvertFrom-Json
$Job | Format-List
~~~

新任务停在待确认。请本人在工作台核对目标、正文和权限后决定是否启动，实际执行可能消耗站点额度。已结束任务的继续工作需要新建和读取答复权限，返回新的任务编号，仍由本人确认。任务授权不会自动跨入口共享。

## 授权固定副本

工作台快捷入口在「设置 → 站点与限额 → 客户端配置」。选择客户端、模型和范围，复制 PowerShell 预览命令即可。界面会显示当前收件目录。选择执行时可指定逐条确认。以下命令展示相同流程。

在工作台「设置 → 保存位置与 WSL」查看当前任务数据目录，在该目录下建立或打开 `inbox`。也可让可信主端按[沙箱说明](../SANDBOX.md)准备材料。将准备外发的副本放在其中一个子目录，下面用 `unit` 举例。请勿链接或挂载原项目。忽略规则与工作台一致，使用 `.gitignore`、`.relayignore` 和 `.relayprivacy`。每个材料包最多 500 个文件，单个 32 MiB，合计 64 MiB。

~~~powershell
$Client = (Resolve-Path .\plugins\relay-workers\client.mjs).Path
$CopyOptions = @('prepare','claude-code','--mode','live','--access','dispatch',
                 '--provider','my-provider','--model','your-model-id',
                 '--bundle','unit','--copy','exec','--command-review')
$Preview = node $Client @CopyOptions | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$Preview.preview) { throw '未取得预览' }
$Preview | Format-List provider,model,endpoint_scope,upstream_gateway,level,command_review,file_count,bytes
$Preview.files | Format-Table file,sha256
~~~

核对客户端、站点、模型、文件清单及权限。可选 `--copy read` 只读、`--copy write` 读写或 `--copy exec` 隔离执行。只有执行档可附加 `--command-review` 要求逐条确认。选择回环或聚合网关时，预览会显示接入范围与上游路由属性。聚合网关可能将任务转给其他模型服务，确认前请核对其路由。其他客户端可将示例中的 `claude-code` 改成 `agy`、`opencode`、`cursor` 或其他已支持的入口。

确认后再执行下面的命令。传入预览摘要可防止预览后材料被替换。

~~~powershell
$Grant = node $Client @CopyOptions --expect-copy $Preview.copy_binding --confirm | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$Grant.matches_current) { throw '请重新核对副本和授权' }
$Grant.config
~~~

派单仍只传任务正文、操作编号和初始版本。每次派单由 Relay 复查原清单、文件哈希和当前忽略规则，新增文件不会被带入。文件被改动、移走或新增忽略时请重新授权。受限客户端不能选择新路径、自动确认或打开搜索。工作台收窄了初始范围或另外扩大实时权限后，原授权不再读取超出原范围的任务。答复可能引用所选文件内容，请同时核对客户端和模型服务的可见范围。

原任务运行期间可排队追问。已结束后请从固定副本重新派单，或在工作台核对变更后接续。策略 v4 由本机生成，授权目录含相对文件名、哈希和配置路径，不要发给外部站点。已有 v3 文字授权不会自动获得副本能力。

## 只读检查与撤销

需要请另一入口检查某个任务的用量或等待情况时，可建立独立的 `inspect` 授权。继续使用上面的 `$Client` 和 `$JobId` 变量。先运行预览，再由本人核对并执行带 `--confirm` 的命令。

~~~powershell
$CheckOptions = @('prepare', 'api', '--mode', 'live', '--job', $JobId, '--access', 'inspect')
node $Client @CheckOptions
$Check = node $Client @CheckOptions --confirm | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$Check.matches_current) { throw '检查授权未建立' }
$Query = @{job_id=$JobId} | ConvertTo-Json -Compress
$Query | node $Client call api live $Check.policy worker_usage
$Query | node $Client call api live $Check.policy worker_diagnostics
~~~

`inspect` 只对明确指定的任务生效。查看状态、等待、续读事件、检查用量和诊断均不会获得答复正文或写权限。用量和诊断在同一份任务快照上核对授权、读取计数并返回进度，任务仍可继续运行。

~~~powershell
node $Client links --mode live
node $Client revoke $Check.link_id --mode live
node $Client revoke $Check.link_id --mode live --confirm
~~~

每次授权有单独的 `link_id`，撤销其他授权时替换为对应编号。撤销对新调用和等待中的返回即时生效，保留原任务和已有回执。若 `matches_current` 为 false，核对安装目录、Node 路径和配置是否变化。旧版本缺少站点绑定的授权可查看和撤销，无法继续调用。请本人使用 `prepare` 重新授权，避免重发既有操作。

## 自定义策略

推荐通过上述命令生成策略。需要人工配置时，可参考 [policy.example.json](policy.example.json) 的第 3 版结构。示例中的站点、模型和全零 `destination` 仅为占位值。请按 `prepare` 预览中的原值填写三项，按需缩减工具并设置 `jobs` 和 `blocked_jobs`。检查入口必须指定 `inspect: true`、非空任务列表以及检查工具子集。策略放在只有本人能修改的目录，勿放入共享项目或插件缓存。用 `node $Client config api $Policy` 检查配置，`$Policy` 为本机策略文件绝对路径。

## 本机 Node API

使用发布包内的 `client.mjs`。将下例保存到解压目录之外的独立 `.mjs` 文件，调用时依次附上已核验的 `client.mjs` 绝对路径、策略绝对路径和已授予 `api` 入口的任务编号。保持解压目录与校验清单一致。

~~~js
import { pathToFileURL } from 'node:url'
const [modulePath, policy, job_id] = process.argv.slice(2)
const { openRelayClient } = await import(pathToFileURL(modulePath))
const client = openRelayClient({policy, entry: 'api', mode: 'live'})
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

也可用 `call <入口> live <策略绝对路径> <工具名>` 读标准输入中的一个 UTF-8 JSON 对象，成功时标准输出为 JSON，失败时标准错误输出包含 `error.code` 和中文说明。MCP 使用同样的参数和错误码。调用工具前需完成 MCP 初始化。无需 HTTP 端口、额外凭据或 MCP 令牌。

## 工具范围和操作规则

| 工具 | 必传字段 | 行为 |
|---|---|---|
| worker_spawn | task、operation_id、expected_version 为 0 | 创建待本人确认的任务，限本人绑定的交互站点与模型。仅固定副本预设允许指定范围的文件与命令，均禁用搜索和自动换站 |
| worker_status | job_id | 查状态、任务范围和 `event`，不返回答复正文 |
| worker_events | job_id、after_event | 从 0 或上次的 `last_event` 续读，`has_more` 为真时还有下一页。单页最多 80 项，只含进度元数据 |
| worker_wait | job_id、after_event | 等待事件或终态。可选 `seconds` 取 1 到 85，默认 30。超时不取消任务 |
| worker_result | job_id | 查获准的文字结果，默认 240 字。按需传 `limit` 取 1 至 2,000 字。续读时把 `answer_page.next_offset` 作为 `offset`，并传 `answer_page.reply`。检查 `partial` 等状态后再审阅，切勿自动执行 |
| worker_message | job_id、message、operation_id、expected_version | 待确认时追加，运行中排队供本人核对。完成后的续作还需新建与读取结果权限，返回新任务编号，须本人确认 |
| worker_cancel | job_id、operation_id、expected_version | 取消未结束任务，不撤回已发材料 |
| worker_usage | job_id | 仅 inspect。返回本任务的 `local` 计数、耗时和 `tokens`，未知值为 null。没有费用、余额、站点窗口或其他任务统计 |
| worker_diagnostics | job_id | 仅 inspect。返回本任务 `diagnostics` 的暂停状态、等待输入状态、队列长度、排队时间和重试进度。没有消息、失败原文、站点汇总或控制操作 |

- 入口由启动参数和本机策略指定。MCP 自报名称不参与授权。回应的 `requested_by` 标识当前入口，`created_by` 标识同一策略下的创建入口。其他来源显示 `untracked`。任务编号仅在创建入口或手工列入 `jobs` 的入口有效。禁止名单优先。每次调用及返回时都会重新检查策略。
- 新操作用新的小写 UUID。提交前读取 `event` 并作为 `expected_version`。同一请求重试时保留入口、策略路径、编号和全部参数。跨入口接手先读状态和事件，禁止替原调用者重放。遇 `VERSION` 请核对错误中的 `current_event`、`status` 及 `retry_hint`。缺少预期版本时同样会附上可核对的进度。遇 `PENDING`、`UNAVAILABLE` 或中断先在工作台核对实际结果。已登记但无回执时不要换编号再次提交。恢复等待请用已确认的游标。
- 追问时保存返回的 `job_id`、`operation_id` 和 `message_id`。在原任务的事件中按消息和投递编号核对。`message.queued` 表示排队，`message.claimed` 表示等待客户端回执，`message.accepted` 表示客户端已收件。出现 `message.uncertain` 时由本人在工作台核对，避免重复发送。待确认任务的追加内容直接更新本机草稿，没有单独的投递回执。
- 检查请求只返回通过任务编号、范围和版本核对的计数。若收到 `VERSION`，请先续读事件。只读请求可按需重新查询。Token 数量为任务累计记录，不能据此认定站方账单、所有其他入口的配额或 503 的原因。
- 受限入口不提供管理授权、启动确认、重试、终端按键、同站重建、跨站接力、比较方案、独立审查或本人验收。需要这些操作时请回到主端和本人工作台。创建独立审查或接力任务不会把原任务授权自动转给新任务。
- 样例只有 `codex` 能新建和看答复。其他入口默认只可查指定任务的状态和事件，初始没有指定任务。本人按需增加工具。消息和取消权限同样适用于该入口获准的所有公开文字任务。请分别设置独立入口。禁止名单能明确停用创建者访问。
- 授权以本机用户和可信的启动配置为边界。能够自行运行本机程序、指定其他策略、改写配置或使用完整插件的程序仍拥有相应的本机权限。不要将这一入口作为对不可信本地程序的强隔离，不开放给远程用户。只有工作台或独立终端能够由本人确认和接管。
- `client-access.sqlite` 位于对应模式的本地数据目录，保存操作摘要、入口名、工具及关联的任务编号，不记录消息正文。旧自定义策略的操作与创建关系绑定规范化策略路径和模式。prepare 生成的授权按模式共享操作编号，换授权不能重放同一编号。迁移、改名、删除索引或重用旧入口名可能改变历史操作关联。迁移前先停止新请求，核对回执，保留数据及策略原路径，勿重发旧操作。
- 遇到 `ARGUMENTS` 可按 `issues` 提示修正字段及取值范围。遇到 `TARGET` 需核对站点和模型，`REAUTHORIZE` 表示旧授权缺少绑定信息。正式版只接受 `live` 模式。
- 后端等待超时为请求秒数加 20 秒。Codex、AGY 和 DeepSeek 的生成配置为外层调用预留 130 秒。自带短超时的其他客户端请缩短 `seconds`。连接中断后，下次显式调用会重建连接，不自动重发写操作。

## 已验证范围

2026-12-16 在 Linux 独立临时目录中复核，第三方进程禁用外网。两套模拟站点的正式入口均只创建待确认任务，已验证跨站、跨模型、同名改址、撤销和重连。正式账号、生产站点、第三方模型调用、Windows 和 WSL 部署仍待目标环境验收。

| 组件 | 实测和限制 |
|---|---|
| Codex CLI 0.177.4 | `mcp get` 读取 TOML 和临时 `-c` 参数，未请求推理 |
| Claude Code 2.1.347 | 通过官方 `mcp add-json` 在临时的 local 范围启用，`mcp get` 真实连接并移除。项目文件未批准时显示 Pending approval。未启动 `--mcp-config` 的交互会话 |
| OpenCode 1.19.6 | `OPENCODE_CONFIG` 和项目 `opencode.jsonc` 均能通过 `mcp list` 连接和发现工具 |
| DeepSeek Harness 0.3.0-rc.2，Node 24.22.3 | CLI 的 `web --patch --dump-config` 组合配置通过。使用官方 McpClientHost、Cordis 和临时工具登记表，实测发现、拒绝越权、接手测试任务、追加要求、同号重试和增量续读。另用独立 inspect 授权核对任务用量和诊断，未改变任务版本。没有启动模型 |
| Google Antigravity CLI 1.5.31 | 实测全局 MCP 配置的读取、禁用、启用和移除及 ACP 初始化。`mcp list` 未显示仅在工作区的配置。`--add-dir` 依据[官方发现规则](https://antigravity.google/docs/customization-discovery/)，真实会话内的连接、工具使用尚未验收 |
| Cursor | 已用 MCP SDK 读取导出片段并启动 stdio，未在 Cursor 应用内验收 |
| 其他 API | MCP SDK 模拟跨入口派单、重连、撤权、追问及取消。实测 Node API 的中止等待与关闭 |
