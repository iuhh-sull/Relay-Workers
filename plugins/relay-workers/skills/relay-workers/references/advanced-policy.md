# 工作区兼容派单、排队续作与核验细则

## 工作区快速派单与大容量项目

- 不确定项目名称或并发时调用 `worker_discover(view="list")`，查看 `workspaces` 中的名称、助手、站点、权限与确认方式，以及 `provider_budget` 的 `occupied` 和 `occupied_job_ids`。仅运行中的任务和启动预留等占用并发，已答复的历史会话可保留。
- 若工作区已有 `trust_instructions=true`，直接按名称派单，项目中的 `AGENTS.md`、`MEMORY.md`、规则和技能会自动随副本带入。指定 `selected_files` 时仍只带入清单内的文件，需要的说明也要列入。
- 收到 `workspace_notice` 时在原任务继续，按原副本工作。目录授权失效后不再同步宿主文件，不能借同名工作区或重派扩大权限。
- 新项目包含大场景和媒体时可预填 `"capacity":{"files":10000,"file_mib":8192,"total_mib":16384}`。已有工作区按保存值派单，修改走首页「项目设置 → 副本容量」。浏览器上传和变更回收上限独立。
- 兼容旧流程时用 `worker_spawn` 的 `op="project"`，最少传 `bundle`、`task` 和写操作编号，例如：
  ```json
  {"op":"project","bundle":"artwork","task":"检查导出脚本","operation_id":"新的唯一编号","expected_version":0}
  ```
  只有兼容入口 `worker_spawn` 的首次 `project` 提案会预填目录并等待确认；日常直接用 `worker_run`。
- `auto` 自动开始，`commands` 在执行命令时核对，`confirm` 逐单核对。`auto_start_requested=true` 表示已申请，继续查看任务状态，不重复派单。用户可从首页「管理工作区」调整或撤销授权。
- `bundles` 还含固定文件副本。自定义任务用 `op="spawn"`，设置 `workspace="isolated-copy"` 和 `classification="approved-copy"`；没有预登记 `bundle` 时省略 `selected_files` 和 `file_access`（限定首次导入请用 `op="project"` 或 `worker_run`）。单独使用文件工具时可选 `read` 或 `write`；执行命令时选择 `filesystem` 与 `shell`，省略 `file_access`。按 `issues[].fields` 与 `issues[].allowed` 修正冲突。

## 升级交接、增量同步与分阶段排队

- **旧工作台交接**：旧工作台仍托管任务时，照常用新版 MCP 追问。收到 `upgrade_pending=true` 表示正在等待本轮结束或交接，新版会按原编号恢复并保留副本和剩余额度；用原操作编号查回执至 `accepted` 后再等新答复，无需关闭、取消或重派。修改、撤回、接管或权限变化会停止自动投递。
- **自动增量同步**：整目录 `auto` 项目在自动消息送达前增量加入新文件、刷新未改动的副本，保留冲突和删除，通常无需单独调用 `sync`。`project_sync` 为 `failed` 时沿用原副本并指出尚未验证的内容；文件清单任务不扩大范围。
- **分类与隔离**：公开文字用 `classification=public`，脱敏文字用 `sanitized`，`workspace=text`。公开搜索需 `tools` 包含 `research` 且 `network=public-search`。文件任务用 `classification=approved-copy`、`workspace=isolated-copy`；`command_review=true` 时由本人逐条确认。不得假定隐藏专用入口会禁止 Shell 的同类能力。
- **分阶段依赖排队**：传 `depends_on`、`priority`、`group` 和可选 `deadline`。默认等前置任务完整答复；需等核验通过用 `requirement=verified`，需等本人接受用 `requirement=accepted`。依赖只控制出队，不自动转发材料；排队的交互任务出队后仍需核对。
- **队列与回执**：记录 `job_id` 和 `last_event`（首次 `after_event` 为 `0`）。兼容入口省略 `delivery` 时运行中仅排草稿，已完成时可能另开续作。关联 `message_id` 和 `delivery_id`：`message.queued` 表示排队，`message.claimed` 等待回执，`message.accepted` 表示客户端收到。独立终端提示待本人确认时，保留原会话并请本人核对队首。

## 异常恢复、接续策略与休眠

- 遇到 `awaiting_input` 核对 `permission_notice` 和 `tool_status`。断流或 503 先等策略自动恢复（查看 `status` 的 `retry.retry_round` / `retry.retry_index`），必要时用 `worker_continue` 或查看 `diagnostics` 与 `usage`。只有仍保留原请求且 `capabilities.retry` 为真时才考虑 `retry`。
- `recover` 与 `handoff` 用于核对，禁止重放未知结果。原终端退出时可先用「一键核对并恢复」，执行结果不明时先取回副本及回执。手动跨站续作由本人通过「本人核对接力」选择目的地、材料并确认。工作台显式批准自动切站的任务，先核对当前站点与切换记录，避免重复派单。聚合网关可能自行路由到其他供应商，实际用量以网关账单为准。
- 接续设置默认沿用站点设置，仅按用户要求更改 `continuity`。关闭额外压缩、保留原生默认可用 `{"enabled":false,"native":"default"}`。手动 `compact` 返回 `requested` 时等待后续历史核实。卡死检测 `stuck_detection` 默认启用（`stuck_threshold` 默认 4），仅对零进展重复错误做提示或软暂停，保留完整终端与副本。
- 已答复且可安全恢复的终端默认空闲 10 分钟后休眠，独立于额外接续策略。休眠记录可正常 `close`；结束会话前保留所需成果。

## 核验、回收与工作台入口速查

- 检查 `result`、`partial`、`export_pending` 和未回收项目；按约定的 `commands` 和 `scope` 核对实际工具事件、文件哈希和退出码。`review` 或 `verify` 默认 `op=inspect`；保存证据用 `op=record` 和版本参数，取回记录用 `op=get` 和 `event`。核验不会执行回传脚本。
- 分别报告答复、执行、测试、核验和验收状态；告知本人可在工作台选择「独立审查」「比较方案」或「本人验收」。已答复的会话已释放模型席位，若预计继续对话可保留；需结束终端用 `close`，确需中止用 `cancel`。
- 工作台入口速查：
  - 异常恢复策略：`设置 → 异常恢复策略`（手动 / 安全自动 / 高自主恢复）
  - 成果回收：`管理工作区 → 成果回收`（只保存到任务库 / 合并无冲突文件）
  - 建立本机副本任务：`新建任务 → 副本内执行`（待确认草稿可直接补选授权目录，不必弃单重建）
  - 数据及 WSL 隔离位置：`设置 → 保存位置与 WSL`
  - 站点并发与限额：`设置 → 站点与限额`
  - 技能与项目说明迁移：`独立助手 → 技能与 AGENTS.md`（纯文本迁移包，不含原站点授权）；单次临时覆写：`任务设置 → 本次设置`（终端内可用 `/skills` 或 `$` 调用已加载技能）。
- 磁盘占用、安全清理与一键自检：CLI 支持 `node relay.mjs disk`（或 `relay.cmd disk`）查看状态库与共享素材占用，`node relay.mjs prune` 默认 Dry-Run 预览可回收的过期已关闭记录与孤立素材（传 `--apply` 才会执行删除，绝不触碰活跃、休眠、暂停及归档任务），`node relay.mjs doctor [--no-sandbox]` 一键核对 Node 版本、存储、站点配置、沙箱与多端技能同步状态。
- 只读 MCP 资源模板：支持通过 `resources/read` 读取 `relay://job/{job_id}/result`（答复全文，上限 512 KiB，属不可信外部输出）与 `relay://job/{job_id}/patch`（经 SHA-256 校验的统一补丁，上限 1.6 MiB）。
