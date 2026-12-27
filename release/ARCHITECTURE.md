# Relay Workers 2.7.0 架构与接口

## 2.7.0 数据一致性

面板协议 44。本机确认绑定请求、授权、文件内容和有效期。持久分类索引按摘要分桶，预览正文不写入索引。单个扫描线程最多保留 32 MiB、10000 份未命中敏感规则的小文件字节。监听中断或文件身份不可靠时重新读取。重启后重新验证原件，导入仍需密封独立快照。

工作区按原基线、当前原件和副本判断刷新。同步记录层摘要、文件进度和操作号。回执丢失时先核对摘要，未核对路径暂缓写回。收集端按任务与连续授权记录已撤销的路径和版本，手工重新应用需要本次清单和本机版本均匹配。

## 一次任务怎样流转

可信主端可用 `worker_run` 按指定目录直接导入，或用 `worker_spawn(op="project")` 提交新目录草稿。工作台协议 44 负责任务配置、确认、投递和回执。创建任务时保存独立输入快照。排队任务先等待资源和依赖。交互任务在本人核对或匹配本机预先授权后申请运行名额，启动隔离终端，网关负责请求和回执。收到完整答复后释放站点名额，保留任务与副本供追问。成果默认留在任务库。启用项目自动合并时，回收过程按授权写回无冲突新增和修改。测试证据及最终验收分别记录。

| 入口或目录 | 职责 | 交接点 |
|---|---|---|
| `server.mjs` | 无参数时提供 MCP stdio 服务，另有 cli、desk、panel、attend、legacy 入口 | 同一份 2.7.0 构建，独立进程 |
| `relay.mjs`、`src/interfaces/cli.ts` | 解析命令行并调用同一套 MCP 处理函数，输出一份 JSON | 短命令退出时保留独立后台和任务。参见[主端命令行](README.md#主端命令行) |
| `src/interfaces/feedback.ts` | 在主端返回前裁剪预览、事件和列表 | 本地答复、工具证据和操作回执保留原文。分页以 Unicode 码点计数，传 reply 可核对轮次 |
| `src/main.ts`、`src/interfaces` | 注册工具、版本校验、事件等待、用量统计 | 新增写接口使用 operation_id 和 expected_version，旧写接口保留兼容 |
| `src/panel.ts`、`src/application`、`frontend` | 本地工作台、事件推送、消息投递与接管 | 工作台静态资源随包提供，浏览器关闭后 desk 可继续运行 |
| `src/config`、`src/task-policy.ts` | 校验任务、解析继承和配置来源、保存版本快照 | CLI 只接收已装配的设置，逐项见 [兼容清单](../src/config/COMPATIBILITY.md) |
| `src/orchestration` | 依赖、优先级、准入、运行租约、停止和重试 | 跨进程共享 SQLite 写锁，预算见 [调度说明](SCHEDULING.md) |
| `src/attend.ts`、`src/runtime`、`src/terminal` | 交互 CLI、终端帧、手动改档、同站切换 | 仅一个控制者可输入，命令回执独立核实 |
| `src/runtime/native-agents.ts`、`sandbox/client.py` | 原生子代理请求并发、回执关联和取消 | 父子请求共用任务权限与总预算，站点并发另行核对 |
| `src/orchestration/compute.ts`、`src/box.ts`、`sandbox/launch.sh` | 预留 CPU、内存、工作盘和显存，启动独立进程 | [资源说明](COMPUTE.md)区分已预留、已生效和采样值 |
| `sandbox/images.py`、`sandbox/install-cli.py` | 工具镜像构建、验证、修订版锁定与回退 | [工具镜像](IMAGES.md)按名称维护，任务绑定实际修订号 |
| `src/transport/package-download.ts`、`sandbox/registry.py` | 为获准任务转发白名单软件源下载 | 只允许公开 HTTPS 下载，独立于站点搜索 |
| `src/application/render.ts`、`sandbox/render.py` | Blender 单帧渲染、取消及 PNG 回收 | [渲染服务](RENDER.md)与命令行 GPU 独立授权 |
| `src/automatic.ts` | 已批准的 SDK 后端 | SDK 的协议能力与交互式 CLI 分开判断 |
| `src/gateway.ts`、`src/relay.ts`、`src/transport` | 目录、SSE、退避、共享冷却、输出检查 | 工作台接收临时预览，CLI 只接收已完整校验和提交的响应 |
| `src/context`、`src/providers` | 交互计数、用量、模型兼容、压缩及接续 | [Magpie 适配](MAGPIE.md) 独立于实际客户端能力 |
| `src/storage`、`src/sessions`、`src/memory` | 任务、事件、队列、检查点、事实、持久记忆 | 本机数据与旧版分开，见 [记忆管理](MEMORY.md) |
| `src/privacy.ts`、`src/permissions`、`src/extensions` | 出站检查、授权范围、组件回执和撤销 | [扩展说明](EXTENSIONS.md) 列出实际支持范围 |
| `src/artifacts`、`src/compatibility` | 基线、差异、证据与旧版只读导入 | 保存副本和核验记录，见 [迁移指南](MIGRATION.md) |

## 主端 MCP 工具

默认主端 MCP 提供 12 个工具。如需独立入口，可在启动服务的环境中设置 `RELAY_MCP_PROFILE=full`，重启后使用完整模式的 40 个独立入口。下文涉及独立工具名称时，默认模式按下表选取相应操作。受限客户端按自己的授权清单工作。

| 默认工具 | 选择方式 |
|---|---|
| `worker_run` | 首次传 folder 和 task，多站点时指定 provider。复用传 bundle。可选 preset、compute、persistent、retry_mode 或 inherit_from |
| `worker_continue` | 传 job_id，可附 message，按原任务状态追问或接续 |
| `worker_collect` | 传 job_id，按项目预设处理。只读检查加 op="inspect" |
| `worker_discover` | `view` 取 list、health、assistants 或 capabilities |
| `worker_spawn` | `op` 取 project、spawn、batch 或 enqueue |
| `worker_wait` | 传 `job_id` 或 `job_ids`。单任务可传 `after_event`，多任务可传 `after_events`。若有其他任务就绪或有新进展，按 `also_ready` 中的编号逐项核对。超时保留任务 |
| `worker_inspect` | `view` 取 status、events、result、usage、diagnostics、review 或 verify |
| `worker_message` | `op` 取 send、receipt、list、jobs、edit、remove、reorder 或 clear。协作板用 `post`、`post_many` 和 `board`，完整模式对应 `worker_queue` |
| `worker_control` | `op` 取 status、sync、pause、resume、retry_mode、stop_retry、retry、cancel、close、compact、checkpoint、recover、handoff 或 render。渲染参数放在 `params` |
| `worker_panel` | 获取本机工作台链接，按需传 job_id |
| `worker_admin` | `area` 取 create、config、permissions、extensions、components 或 images，子操作放在 `params` |
| `worker_memory` | 按 op 和准确作用域查询、添加或维护记忆 |

新建任务设 `retry_mode:"continuous"`，已有任务用 `worker_control({op:"retry_mode",job_id,retry_mode:"continuous"})`。每轮 5 次，从下一次模型请求生效。有限模式可传 `retry_mode:"limited",retry_limit:3`，关闭用 `retry_mode:"off"`。用 `worker_control({op:"stop_retry",job_id})` 只停止当前请求的后续重试，返回的 `requested` 表示是否有可停止的重试。已发出的请求继续接收答复。参见[命令行操作](README.md#持续重试)。

`worker_run`、`worker_continue`、`worker_collect` 和自动消息可由服务维护操作编号和版本。其他要求版本的新建操作使用唯一 `operation_id` 和 `expected_version=0`，更新时填写对应任务或配置版本。收到冲突回执先核对当前事件，避免重复提交。支持进度通知的客户端可传 `_meta.progressToken`。

## 让主端在原任务继续

1. 对已授权整份目录且允许自动开始的项目，`worker_control(op="status",job_id=...)` 显示 `workspace_sync.available`。有新文件时用 `op="sync"`，附原任务编号、刚取得的 `expected_version` 和新 `operation_id`。无需再次提供目录。轮询 status 核对同一 operation 已 done，检查新增、跳过、提醒和冲突数量。
2. `worker_message` 传 `delivery="auto"`、原 `job_id` 和普通文本 `message` 即可。默认等候 6 秒，若还在队列中则返回当前状态，后台继续投递。正在执行时优先插话，也可从已保存的副本唤醒同一任务。单独排队用 `delivery="draft"`。保持兼容时省略 delivery，已完成任务可能另开续作。
3. 用 `worker_message(op="receipt",job_id=...,operation_id=...)` 查看投递状态，完整模式对应 `worker_queue` 的 receipt。录入队列与客户端接收有时间差。只认 accepted，不能根据文本相同推断已送达。原终端已换、用户接管、已编辑消息或原副本不再具备投递权限时，保留未送达的草稿。

## 用主端 Agent 派发项目任务

缺少工作区名称时调用 `worker_discover(view="list")`。`workspaces` 提供已授权工作区的摘要，`bundles` 也包括固定副本。首次直接导入时只传用户指定的项目路径和目标。主端安装了完整插件且具备本机目录权限时，`worker_run` 会立即扫描并保存新工作区，不经过草稿核对。以下示例用 `standard` 允许在副本里修改与测试。把路径和站点编号换成本机的值。

```json
{
  "folder": "D:/Projects/demo",
  "provider": "my-provider",
  "preset": "standard",
  "task": "检查导出脚本，补测试并说明改动"
}
```

`preset` 可选 `review`、`standard`、`autonomous` 或 `all_allow`。`compute` 可覆盖资源、子代理并发和修订版。未选预设时，新建允许自动执行命令的工作区默认启用 `compute.workspace_cli`，可直接执行副本里的 Linux 工具。依赖下载、搜索、GPU 和子代理默认关闭。已有工作区沿用授权上限。新目录可传 `include`、`ignore`、`selected_files` 和 `lock_manifest` 收窄范围或锁定输入。已有目录的筛选规则在工作台修改。命名镜像由 `worker_admin(area="images",params={...})` 管理，完整模式为 `worker_images`。状态为 `running` 时以原 `operation_id` 查询 `status`，完成后复用返回的 `compute`。单帧渲染使用 `worker_control(op="render",params={...})`，完整模式为 `worker_render`。

`workspaces[].trust_instructions` 表示该工作区是否自动带入项目说明、记忆、规则和技能。可信主端直接导入新目录时默认开启。已保存项目可在工作台修改。主端按原方式引用工作区即可。显式传入 `selected_files` 时只处理清单内的文件，自动导入不会追加清单外的说明。

工作区授权变更后，已保存隔离副本的单站点任务可返回 `workspace_notice`。原站点、助手和副本检查通过后，主端可以给已启动任务的原副本发消息。新任务的启动确认与原副本追问分开检查。目录同步和写回要求连续授权。撤销或更换助手、站点时，按原绑定和导入版本保留已收紧的副本工具限制。同名重建不会恢复旧授权。成果核对回退到原副本时会注明未核对本机文件。

旧终端交接由 `src/application/desk-upgrade.ts` 协调。新版在本地加密保存追问，回执显示 `upgrade_pending=true`。旧终端利用已有的进程设置机制，在空闲时验证副本并保存检查点。兼容旧协议时请求携带原超时值，截止时间保持不变。新版等待旧租约释放并检查可用并发，核对原消息、工作区授权和版本，再将同一消息放回队首并按原投递编号唤醒。工作台重启时仅恢复草稿。

希望用户先核对目录时，首次派单可传下面的 `worker_spawn` 参数。把路径、站点编号和操作编号换成自己的值。

```json
{
  "op": "project",
  "folder": "D:\\Projects\\artwork",
  "bundle": "artwork",
  "provider": "magpie",
  "task": "运行导出脚本的现有测试，报告失败原因",
  "access": "exec",
  "mode": "commands",
  "operation_id": "artwork-01",
  "expected_version": 0
}
```

在回执的工作台链接里确认导入。`access` 可用 `read`、`write` 或 `exec`，分别对应只看文件、修改副本、修改并测试。`mode` 可用 `auto`、`commands` 或 `confirm`，分别对应自动开始、运行命令前问我、每次开始前问我。首次省略时通常建议 `exec` 和 `auto`，审查员仅能只读。首次导入可传 `selected_files`，例如 `[{"file":"scripts/mesh.py"}]`。新工作区会记住这些相对路径，指定的 `sha256` 只核对本次输入。工作区摘要中的 `files_only=true` 表示重用时自动沿用清单。只有工作台能扩大授权。

已授权工作区沿用站点与助手。主端可自行派单和继续原对话。每单可调整 `access`，用 `selected_files` 限定交付文件。未选择开启检索的预设时，新工作区默认关闭搜索。已获项目授权时用 `network="public-search"` 查询公开资料，用 `network="disabled"` 仅本次关闭搜索。软件源下载由 `compute.packages` 单独设置。省略则沿用项目选择。也兼容 `public_search` 布尔值。已明确授权的 `auto` 和 `commands` 项目可用 `worker_message` 的 `delivery="auto"` 续聊，后者保留命令审批。

```json
{
  "op": "project",
  "bundle": "artwork",
  "task": "检查本次修改的回归风险",
  "operation_id": "artwork-02",
  "expected_version": 0
}
```

`auto_start_requested=true` 仅表示已申请自动开始。用 `worker_inspect` 核对任务状态。若工作台未能及时启动、授权已变或环境未准备好，打开原任务处理，避免重复派单。待确认回执中的 `confirmation_hint` 和 `workbench_shortcuts` 可帮助定位入口。

### 固定副本和自定义参数

对固定副本使用 `op="spawn"`。选择 `workspace="isolated-copy"`、`classification="approved-copy"` 和已登记的 `bundle`。如只交部分文件，`selected_files` 可填 `[{"file":"src/main.ts"}]`。没有已登记副本时，省略 `selected_files` 和 `file_access`，在原草稿补绑目录。

| 需要的范围 | 参数组合 |
|---|---|
| 读取或修改文件 | `tools=["filesystem"]`，`file_access` 取 `read` 或 `write` |
| 修改并运行命令 | `tools=["filesystem","shell"]`，省略 `file_access` |
| 逐条审批命令 | 在执行权限上增加 `command_review=true` |

参数不兼容时查看 `issues[].fields` 和 `issues[].allowed`。审核角色只允许读取。希望自动开始指定固定副本时，到「独立助手 → 权限上限」勾选交互站点和指定的项目包。固定副本校验已授权文件内容，工作区按目录授权筛选新快照。

## 消息、状态和故障边界

- 每次新写入使用新的操作编号。网络回执丢失时保留原编号及相同参数，先查事件和队列。版本冲突时先读取最新状态。请求被受理、终端缓冲收到按键、客户端确认用户输入、模型完整答复是四个不同阶段。
- 任务编号跨内部会话保持稳定。任务的事件序号、配置版本、客户端会话世代和终端控制世代各自独立。调用 `worker_events` 时传入已读的 `after_event`，用返回的 `last_event` 接着读。空闲时用 `worker_wait` 或 `worker_wait_any`。等待到期保留任务。
- 状态、事件和对应的队列或事实变更使用 SQLite 短事务。输入快照、兼容文件和成果文件有独立的落盘流程。执行已发生但未获可靠回执时，需保留现场并人工核对。操作编号只能解决本地重复提交，无法保证外部服务只计费一次。
- 交互网关解析响应片段，检查完成事件、工具声明、参数与审批范围。大帧暂存使用单次请求的临时密钥。模型返回的工具编号和本地执行编号分开跟踪，已提交的调用不能靠重放恢复。
- 对话接近阈值时检查用户指令、回执、审批、预算和交接材料。普通 PTY 可在安全边界准备同站新会话。插话及停止当前轮依赖已授权的协议适配器。工作台的空闲交互终端可直接请求官方 /compact，固定版本按请求元数据区分压缩和答复。收到完整摘要后只保存摘要指纹。下一轮历史中出现对应摘要才重置窗口并记录压缩成功。App Server 使用独立的轮次、事件和历史回执。
- `worker_handoff` 仅返回同站交接预览。手动跨站接力需另行核对材料。只有在工作台明确授权的直连任务才能按候选顺序自动切换，切换时核对目的地指纹、权限和席位，保留原副本并记录事件。受限客户端和旧任务没有这项授权。
- 公开站点和[本机回环网关](LOCAL-GATEWAY.md)使用独立连接池。聚合网关在上游自行选择账号和路由。Relay 核对登记入口，按模型隔离 HTTP 故障的冷却，连接不可达时才对整个网关冷却。参见[故障处理](TROUBLESHOOTING.md)。

## 版本与信任边界

运行数据位于当前用户本机的 `CodexWorkersV2` 目录，凭据单独保管。恢复时需要同一用户的可用本机保护机制。任务正文、工具结果、记忆、网页和外部输出都不能自行授权。隔离环境内的命令可使用镜像提供的工具，授予命令权限前应检查副本内容。包中的第三方声明见插件目录 `THIRD-PARTY.txt`。

开发者在源码工作区运行 `npm run check`、`npm run build` 后可用 `npm run test:v2` 验证主要模块与跨进程接口。打包入口是 `npm run package`。运行包不包含开发日志、开发记忆、测试数据或主机安装状态。
