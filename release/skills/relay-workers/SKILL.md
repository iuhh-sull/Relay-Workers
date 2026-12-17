---
name: relay-workers
description: 在用户授权下调度 Relay Workers 外部助手，管理任务副本、会话、进度和成果核验。
---

# 调度外部助手

先看当前连接的工具清单。主插件 `relay-workers-v2` 默认有九个入口。若能看到 `worker_list`，请用文末的完整模式对照表。仅有 `relay-restricted` 时，按本人预设的权限使用。默认只能处理公开文字。材料与权限必须来自用户授权的工作区；可在本机工作台配置由本人逐次检查，或由本人启用指定项目自动开始。不得猜测或扫描未授权的宿主路径，不得借 MCP 读取宿主目录。受限派单只传 task、operation_id 和 expected_version，不能自行切站或代为确认。

## 在原任务继续

- 用户追加要求时先找原 job_id。已授权自动开始的项目优先用 `worker_message` 传 `delivery="auto"`、`job_id`、`message`、最新 `expected_version` 和新 `operation_id`。运行中会补充要求，休眠或保存结束后在原编号接续。快捷命令只在本人接管的终端使用。
- 用户说加了文件时，先查 `worker_control(op="status",job_id=...)`。若 `workspace_sync.available` 为真，调用 `worker_control` 传 `op="sync"`、`job_id`、`expected_version=version` 和新 `operation_id`。用 status 查到同一 operation 的 state 为 done 后再追问。只添加新文件，同名内容不会覆盖。无需重传目录或重新派单。
- `queued`、`claimed` 都还没确认送达。用 `worker_message(op="receipt",job_id=...,operation_id=原编号)` 查询，完整模式用 `worker_queue`。已送达为 `accepted`。遇到人工接管、授权变动或结果不明，保留队列并核对，不换号重发。
- 缺依赖或单次工具调用报错后，先读原回执，换用已声明的工具完成其余步骤。读取副本中的渲染图可用 `image(await tools.view_image({path:"render.png"}))`。不要外发未经授权的材料。

## 常用操作

| 入口 | 调用方式 |
| --- | --- |
| worker_discover | 默认 view=list 查看站点、角色、任务、占用和已登记 bundle 名称。view=assistants 查看助手，capabilities 查询配置说明，health 检查本机环境。仅获准查询公开站点目录时给 health 传 provider。本机回环目录由本人在工作台查询。 |
| worker_spawn | op=project 快速派单，默认 op=spawn 直接传任务字段。op=batch 传 jobs，最多十项。op=enqueue 传 job 排队，或传 job_id 和 message 将消息排队。 |
| worker_wait | 传 job_id，必要时加 after_event 等待新事件。传 job_ids 等任一任务完成，不带游标。单次最长 85 秒，超时不会取消任务。支持进度时可传 MCP 请求元数据 _meta.progressToken。 |
| worker_inspect | 默认 view=status。events 按 after_event 续读，result 查成果，diagnostics 查故障，usage 查用量，review 查冲突，verify 核验证据。 |
| worker_message | 自动项目追问用 delivery=auto，op=receipt 查回执。list 查队首，edit、remove、clear、reorder 调整队列，jobs 查看调度及等待原因。 |
| worker_control | 默认 op=status。op=sync 增量导入新文件。可按需 pause、resume、retry、cancel、close、compact、checkpoint、recover 或 handoff。 |
| worker_panel | 返回本机工作台地址，可传 job_id。本人核对后确认、接管或调整权限，禁止代为操作。 |
| worker_admin | 传 area 和 params。create 创建助手，config 管理配置，permissions 检查或申请权限，extensions 预览扩展，components 管理沙箱组件。子操作放在 params.op，组件使用 params.action。 |
| worker_memory | 用 op 选择私有记忆操作，明确 assistant_id、project_id 或 job_id。禁止把私人记忆交给外部助手。 |

写操作使用唯一 operation_id，建议小写 UUID。新任务、助手、组件操作和新增记忆的 expected_version 为 0。修改任务使用最新 event，配置、权限及记忆使用对应记录的 version。遇到 VERSION 先核对 current_event 和回执。结果未知时不要换号重发。同一操作的重试保留原入口、编号和全部参数。遇参数错误按 issues 修正，未知站点先核对 available_providers，禁止自行更换站点。

### 工作台入口速查

- 建立本机副本任务：`新建任务 → 副本内执行`。待确认的 MCP 草稿可直接打开核对页补选授权目录，不必弃单重建。
- 配置数据及 WSL 隔离位置：`设置 → 保存位置与 WSL`。
- 查看站点并发与限额：`设置 → 站点与限额`。

### 工作区快速派单

优先调用 `worker_discover(view="list")`。查看 `workspaces` 中的名称、助手、站点、权限与确认方式，以及 `provider_budget` 的 `occupied` 和 `occupied_job_ids`。仅运行中的任务和启动预留等占用并发，已答复的历史会话可保留。

- 新项目包含大场景和媒体时可预填 `"capacity":{"files":10000,"file_mib":8192,"total_mib":16384}`。已有工作区按保存值派单，修改走首页「项目设置 → 副本容量」。浏览器上传和变更回收上限独立。
- 已有工作区时用 `worker_spawn` 的 `op="project"`，只传 `bundle`、`task` 和写操作编号。站点、助手和权限自动沿用。例如 `{"op":"project","bundle":"artwork","task":"检查导出脚本","operation_id":"新的唯一编号","expected_version":0}`。
- 新项目由主端用同一操作传入用户指定的本机 `folder`、`provider` 和 `task`。可附 `bundle` 起名、`assistant_id` 选助手、`access` 选 read、write 或 exec，`mode` 选 auto、commands 或 confirm。首次仅预填目录，返回工作台链接供用户在原草稿确认。未授权前不读取目录。不要用未核准的数据猜路径。
- 新工作区默认建议副本内全开。确认一次后，助手可读写副本、运行隔离命令并通过所选站点搜索公开网页。公开查询词会出站，命令仍断网。首次传 `public_search=false` 可关闭项目搜索。复用时省略此字段沿用授权，传 `false` 可仅本次关闭。旧项目需要在「项目设置」中开启，不能用 MCP 提权。
- auto 自动开始，commands 在执行命令时核对，confirm 逐单核对。`auto_start_requested=true` 表示已申请，继续查看任务状态，不重复派单。用户可从首页「管理工作区」调整或撤销授权。任务始终使用隔离副本。
- 交互式「副本内执行」允许直接执行且隔离检查通过时，自动提供 Codex CLI 官方 `exec_command` 和 `write_stdin`。逐条确认模式用 `box.run` 提交 `argv`。读写和执行任务可用 `apply_patch`，由 Relay 核对权限后调用 Codex 官方补丁引擎。只读任务不可用。
- `bundles` 还含固定文件副本。自定义任务用 `op="spawn"`，设置 `workspace="isolated-copy"` 和 `classification="approved-copy"`。没有预登记 bundle 时不要传 `selected_files` 或 `file_access`。单独使用文件工具时可选 read 或 write。执行命令时选择 filesystem 与 shell，省略 file_access。按 `issues[].fields` 与 `issues[].allowed` 修正冲突。
- 「独立助手 → 技能与 AGENTS.md」可以导入、勾选并迁移说明。迁移包是纯文本，不含原站点授权。打开「任务设置 → 本次设置」可只改当次模型、档位、说明、预算或空闲时间。终端用 `/skills` 或 `$` 调用已加载技能，模型仍受站点和任务约束。
- 已答复且可安全恢复的终端默认空闲 10 分钟后休眠，独立于额外接续策略。休眠记录可正常 close。结束会话前保留所需成果。


## 派单和续作

1. 先核对是否已有任务。按用户指定的站点、模型、强度和范围派单，单站场景设置 provider 和单项 approved_providers，关闭 fallback。按 provider_budget、站点预留和当前占用安排并发。未授权不得递归委派、外发私人资料、宿主凭据、主端规则或历史记录。
2. 明确目标、允许的材料、输出和验收方法。公开文字用 classification=public，脱敏文字用 sanitized，workspace=text。公开搜索需 tools 包含 research 且 network=public-search。文件任务用 classification=approved-copy、workspace=isolated-copy，仅选择本人授权的副本。按需选择 filesystem、shell 等工具。只读副本指定 file_access=read。普通命令在已授权的隔离区内运行，command_review=true 时由本人逐条确认。不得假定隐藏专用入口会禁止 Shell 的同类能力。
3. 分阶段派单传 depends_on、priority、group 和可选 deadline。默认等前置任务完整答复。需等待核验通过时用 requirement=verified，需等待本人接受时用 requirement=accepted。依赖只控制出队，不自动转发材料。排队的交互任务出队后仍需核对。
4. 记录 job_id 和 last_event，首次读取事件的 after_event 为 0。待确认时追问更新草稿，自动项目用 delivery=auto 在原任务追问。兼容入口省略 delivery 时运行中仅排草稿，已完成时可能另开续作。关联 message_id 和 delivery_id。message.queued 表示排队，message.claimed 等待回执，message.accepted 表示客户端收到。独立终端提示待本人确认时，保留原会话并请本人核对队首。
5. 遇到 awaiting_input 核对 permission_notice 和 tool_status。断流或 503 先查 diagnostics 与 usage。只有仍保留原请求且 capabilities.retry 为真时才考虑 retry。recover 与 handoff 用于核对，禁止重放未知结果。原终端退出时请本人在工作台选择「核对同站恢复」，执行结果不明时先取回副本及回执。手动跨站续作由本人通过「本人核对接力」选择目的地、材料并确认。工作台显式批准自动切站的任务，先核对当前站点与切换记录，避免重复派单。聚合网关可能自行路由到其他供应商，实际用量以网关账单为准。
6. 接续设置默认沿用站点设置。仅按用户要求更改 continuity。关闭额外压缩、保留原生默认可用 {"enabled":false,"native":"default"}。手动 compact 返回 requested 时等待后续历史核实。

## 核验与回收

检查 result、partial、export_pending 和未回收项目。按约定的 commands 和 scope 核对实际工具事件、文件哈希和退出码。review 或 verify 默认 op=inspect。保存证据用 op=record 和版本参数，取回记录用 op=get 和 event。核验不会执行回传脚本。告知本人可在工作台选择「独立审查」「比较方案」或「本人验收」。分别报告答复、执行、测试、核验和验收状态。禁止自动覆盖原件或执行不受信任的脚本。任务结束用 close 释放，确需中止时用 cancel。

## 完整模式兼容

本人为 MCP 服务设置 `RELAY_MCP_PROFILE=full` 并重启后，沿用下列独立工具。选择对应工具时去掉默认模式的分组字段。工作区快捷操作保留 worker_spawn 的 op=project。队列、核验、配置及记忆子操作保留各自的 op。管理操作直接传 params 里的字段。

- 查询使用 worker_list、worker_health、assistant_list、assistant_capabilities。
- 派单与等待使用 worker_spawn、worker_batch、worker_enqueue、worker_wait、worker_wait_any。
- 详情使用 worker_status、worker_events、worker_result、worker_usage、worker_diagnostics、worker_review、worker_verify。
- 追问和队列使用 worker_message、worker_queue。
- 状态与操作使用 worker_control、worker_pause、worker_resume、worker_retry、worker_cancel、worker_close、worker_compact、worker_checkpoint、worker_recover、worker_handoff。
- 管理使用 assistant_create、assistant_config、worker_permissions、worker_extensions、worker_components。
- worker_panel 和 worker_memory 保留原入口。
