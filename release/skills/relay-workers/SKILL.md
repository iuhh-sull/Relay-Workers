---
name: relay-workers
description: 根据任务自主调度已授权工作区的外部助手，选择文件、命令和搜索权限，并行派单，在原会话追问或接续，核验回收成果。
---

# 调度外部助手

## 每次启动进程时自行判断

主 Agent 可以像使用子代理一样主动拆分、派单、跟进、复查和收尾。用户给了目标，且已有授权足以完成时，直接执行，不必等用户说出工具名、指定权限组、代填参数或逐轮按 Enter。一次工作只需选定会影响结果的范围。目标有歧义或几种做法在费用、文件范围或外发内容上有实质差别时，可以主动问一个具体问题并给出建议。其余能独立推进的部分继续做。

1. 用 `worker_discover(view="list")` 查已有任务、`workspaces`、可用助手和 `provider_budget`。先判断能否在原编号继续。适合并行的独立工作，按当前可用并发自主分工，给每单写清任务、可用文件、预期成果和验收方法。指定的站点、预算和范围优先。
2. 每个新进程分别选择下表的 `access` 和 `network`。已有工作区直接 `worker_spawn(op="project")`，带 `bundle`、`task`、新的 `operation_id` 和 `expected_version=0`。需要查看助手上限时用 `worker_discover(view="assistants")`。用真实回执核对有效权限。
3. 用户限定了文件时，首次提议新工作区就传 `selected_files` 的相对路径清单。确认后工作区只导入这些文件，`files_only=true` 表示复用时会自动沿用清单。已有工作区也可传这个参数，仅缩小本单范围。续聊沿用同一份副本。不要借助其他工具、扩大到整个目录、另建副本或同步未指定的文件来绕过限制。只在授权的隔离副本中工作，原项目保持不变。文件范围不够时指出还缺什么，一次问清。不要把宿主凭据、私人记忆或无关对话交给外部助手。
4. 工作区的 `auto` 允许自动开始和直接跟进。`commands` 同样允许 Agent 派单和追问，执行命令时保留审批。`confirm` 按用户设定逐单核对。首次绑定或扩大工作区权限时，先准备草稿和工作台链接，让用户在原单确认。`relay-restricted` 只在已配置的受限范围内操作。主端负责并行调度，工作进程无需递归派单。

| 工作内容 | 本次权限选择 |
|---|---|
| 阅读、解释或独立审查 | `access="read"`。审查时可用 `role="reviewer"` |
| 编辑副本，暂时不执行 | `access="write"` |
| 编程、验证、渲染或建模 | `access="exec"`，可在副本内运行命令和测试 |
| 核对公开 API、版本说明或文档 | 在以上任一档叠加 `network="public-search"`。先确认工作区 `public_search=true` 且助手上限允许 |
| 无需检索或含非公开内容 | `network="disabled"`，不更改工作区授权 |

新工作区默认关闭公开搜索。首次提议 `network="public-search"` 只会提示用户，可在「管理工作区 → 项目设置」勾选「允许公开搜索」。已授权项目可按任务自行决定是否检索。省略网络字段沿用项目设置，兼容 `public_search` 布尔值，这两个字段只传一个即可。仅用可公开的关键词，例如 `Blender bpy.types.Mesh API`。不要把项目文件名、路径、代码或原始日志拼入检索词。公开检索由站点提供，沙箱命令保持断网。

例如在已授权项目里核对一个脚本的 Blender API 用法。按实际项目、文件与操作编号填写。

```json
{"op":"project","bundle":"artwork","task":"按公开文档核对网格接口并列出证据","access":"read","selected_files":[{"file":"scripts/mesh.py"}],"network":"public-search","operation_id":"38ad42a3-aec0-45af-a4b1-c8f5fd2b71aa","expected_version":0}
```

## 在原任务继续

- 需要补证、自查、纠错或用户追加要求时，先找原 job_id。已授权的 `auto` 或 `commands` 项目直接用 `worker_message` 传 `delivery="auto"`、`job_id`、`message`、最新 `expected_version` 和新 `operation_id`。运行中会补充要求，休眠或保存结束后在原编号接续。快捷命令只在本人接管的终端使用。
- 旧工作台仍托管任务时，照常用新版 MCP 追问。收到 `upgrade_pending=true` 表示正在等待本轮结束或交接。新版会按原编号恢复，保留副本和剩余额度。用原操作编号查回执，等 `accepted` 后再等新答复。无需先关闭、取消或重派。修改、撤回、接管或权限变化会停止自动投递。
- 用户授权整份工作区、选用 `auto` 并要求带入新增文件时，先查 `worker_control(op="status",job_id=...)`。若 `workspace_sync.available` 为真，调用 `worker_control` 传 `op="sync"`、`job_id`、`expected_version=version` 和新 `operation_id`。用 status 查到同一 operation 的 state 为 done 后再追问。只添加新文件，同名内容不会覆盖。无需重传目录或重新派单。
- `queued`、`claimed` 都还没确认送达。用 `worker_message(op="receipt",job_id=...,operation_id=原编号)` 查询，完整模式用 `worker_queue`。已送达为 `accepted`。再用 `worker_wait` 等待答复、`worker_inspect(view="result")` 核对结果。需要修正或补证时，Agent 可以直接在原任务发送下一条要求。遇到人工接管、授权变动或结果不明，保留队列并核对，不换号重发。
- 缺依赖或单次工具调用报错后，先读原回执，换用已声明的工具完成其余步骤。读取副本中的渲染图可用 `image(await tools.view_image({path:"render.png"}))`。不要外发未经授权的材料。

## 常用操作

主插件 `relay-workers-v2` 默认提供九个入口。若工具列表里有 `worker_list`，改用文末完整模式的对应名称。

| 入口 | 调用方式 |
| --- | --- |
| worker_discover | 默认 view=list 查看站点、角色、任务、占用和已登记 bundle 名称。view=assistants 查看助手，capabilities 查询配置说明，health 检查本机环境。仅获准查询公开站点目录时给 health 传 provider。本机回环目录由本人在工作台查询。 |
| worker_spawn | op=project 快速派单，默认 op=spawn 直接传任务字段。op=batch 传 jobs，最多十项。op=enqueue 传 job 排队，或传 job_id 和 message 将消息排队。 |
| worker_wait | 传 job_id，必要时加 after_event 等待新事件。传 job_ids 等任一任务完成，不带游标。单次最长 85 秒，超时不会取消任务。支持进度时可传 MCP 请求元数据 _meta.progressToken。 |
| worker_inspect | 默认 view=status。events 按 after_event 续读，result 查成果，diagnostics 查故障，usage 查用量，review 查冲突，verify 核验证据。 |
| worker_message | auto 或 commands 项目追问用 delivery=auto，op=receipt 查回执。list 查队首，edit、remove、clear、reorder 调整队列，jobs 查看调度及等待原因。 |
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

若工作区已有 `trust_instructions=true`，直接按名称派单。项目中的 AGENTS.md、MEMORY.md、规则和技能会自动随副本带入，无需逐项确认。指定 `selected_files` 时仍只带入清单内的文件，需要的说明也要列入。首次导入已筛选的项目时，可提示用户在工作台点「信任并一键导入」或「信任并开始任务」。信任状态由工作区保存，无需在派单参数中传入。

收到 `workspace_notice` 时沿用原任务编号和已保存的副本。只改了设置且原项目、助手、站点仍匹配，当前模式为 `auto` 或 `commands` 时仍可用 `delivery="auto"` 追问。仅在 `workspace_sync.available` 为真时同步。撤销授权、同名重建、改为 `confirm` 或更换助手或站点后，保留原任务供用户在工作台继续。

- 新项目包含大场景和媒体时可预填 `"capacity":{"files":10000,"file_mib":8192,"total_mib":16384}`。已有工作区按保存值派单，修改走首页「项目设置 → 副本容量」。浏览器上传和变更回收上限独立。
- 已有工作区时用 `worker_spawn` 的 `op="project"`，最少传 `bundle`、`task` 和写操作编号。站点、助手和权限自动沿用。例如 `{"op":"project","bundle":"artwork","task":"检查导出脚本","operation_id":"新的唯一编号","expected_version":0}`。
- 新项目由主端用同一操作传入用户指定的本机 `folder`、`provider` 和 `task`。可附 `bundle` 起名、`assistant_id` 选助手、`access` 选 read、write 或 exec，`mode` 选 auto、commands 或 confirm。首次仅预填目录，返回工作台链接供用户在原草稿确认。未授权前不读取目录。不要用未核准的数据猜路径。
- auto 自动开始，commands 在执行命令时核对，confirm 逐单核对。`auto_start_requested=true` 表示已申请，继续查看任务状态，不重复派单。用户可从首页「管理工作区」调整或撤销授权。任务始终使用隔离副本。
- 交互式「副本内执行」允许直接执行且隔离检查通过时，自动提供 Codex CLI 官方 `exec_command` 和 `write_stdin`。逐条确认模式用 `box.run` 提交 `argv`。读写和执行任务可用 `apply_patch`，由 Relay 核对权限后调用 Codex 官方补丁引擎。只读任务不可用。
- 在已授权的隔离副本中，`access="exec"` 且命令免逐条审批时，隔离检查通过并启用原生命令后，`functions.exec` 的 JavaScript 在隔离进程中运行，可用变量、数组方法、异常处理和工具结果编排后续调用。在 `tool_status.parallel_steps=true` 时，可用 `Promise.all` 并行执行独立命令和读取。写入工具按提交顺序执行，可能同时改动同一文件的命令请依次 await。收到 cell ID 时用 `functions.wait` 续等，指定 `terminate=true` 停止该单元。按回执从失败处接续，避免重做已完成的修改。逐条审批、只读及写入模式仍用静态参数。公开搜索须由工具声明并取得授权。
- `bundles` 还含固定文件副本。自定义任务用 `op="spawn"`，设置 `workspace="isolated-copy"` 和 `classification="approved-copy"`。仅对自定义 `op="spawn"` 而言，没有预登记 bundle 时省略 `selected_files` 和 `file_access`。要限定首次导入的文件，请改用 `op="project"`。单独使用文件工具时可选 read 或 write。执行命令时选择 filesystem 与 shell，省略 file_access。按 `issues[].fields` 与 `issues[].allowed` 修正冲突。
- 「独立助手 → 技能与 AGENTS.md」可以导入、勾选并迁移说明。迁移包是纯文本，不含原站点授权。打开「任务设置 → 本次设置」可只改当次模型、档位、说明、预算或空闲时间。终端用 `/skills` 或 `$` 调用已加载技能，模型仍受站点和任务约束。
- 已答复且可安全恢复的终端默认空闲 10 分钟后休眠，独立于额外接续策略。休眠记录可正常 close。结束会话前保留所需成果。


## 派单和续作

1. 先核对是否已有任务。按用户指定的站点、模型、强度和范围派单，单站场景设置 provider 和单项 approved_providers，关闭 fallback。按 provider_budget、站点预留和当前占用安排并发。未授权不得递归委派、外发私人资料、宿主凭据、主端规则或历史记录。
2. 明确目标、允许的材料、输出和验收方法。公开文字用 classification=public，脱敏文字用 sanitized，workspace=text。公开搜索需 tools 包含 research 且 network=public-search。文件任务用 classification=approved-copy、workspace=isolated-copy，仅选择本人授权的副本。按需选择 filesystem、shell 等工具。只读副本指定 file_access=read。普通命令在已授权的隔离区内运行，command_review=true 时由本人逐条确认。不得假定隐藏专用入口会禁止 Shell 的同类能力。
3. 分阶段派单传 depends_on、priority、group 和可选 deadline。默认等前置任务完整答复。需等待核验通过时用 requirement=verified，需等待本人接受时用 requirement=accepted。依赖只控制出队，不自动转发材料。排队的交互任务出队后仍需核对。
4. 记录 job_id 和 last_event，首次读取事件的 after_event 为 0。待确认时追问更新草稿，自动开始和命令确认项目用 delivery=auto 在原任务追问。兼容入口省略 delivery 时运行中仅排草稿，已完成时可能另开续作。关联 message_id 和 delivery_id。message.queued 表示排队，message.claimed 等待回执，message.accepted 表示客户端收到。独立终端提示待本人确认时，保留原会话并请本人核对队首。
5. 遇到 awaiting_input 核对 permission_notice 和 tool_status。断流或 503 先查 diagnostics 与 usage。只有仍保留原请求且 capabilities.retry 为真时才考虑 retry。recover 与 handoff 用于核对，禁止重放未知结果。原终端退出时请本人在工作台选择「核对同站恢复」，执行结果不明时先取回副本及回执。手动跨站续作由本人通过「本人核对接力」选择目的地、材料并确认。工作台显式批准自动切站的任务，先核对当前站点与切换记录，避免重复派单。聚合网关可能自行路由到其他供应商，实际用量以网关账单为准。
6. 接续设置默认沿用站点设置。仅按用户要求更改 continuity。关闭额外压缩、保留原生默认可用 {"enabled":false,"native":"default"}。手动 compact 返回 requested 时等待后续历史核实。

## 核验与回收

检查 result、partial、export_pending 和未回收项目。按约定的 commands 和 scope 核对实际工具事件、文件哈希和退出码。review 或 verify 默认 op=inspect。保存证据用 op=record 和版本参数，取回记录用 op=get 和 event。核验不会执行回传脚本。告知本人可在工作台选择「独立审查」「比较方案」或「本人验收」。分别报告答复、执行、测试、核验和验收状态。禁止自动覆盖原件或执行不受信任的脚本。若预计继续对话，可保留已答复的会话。无需继续时用 close 释放，确需中止时用 cancel。

## 完整模式兼容

本人为 MCP 服务设置 `RELAY_MCP_PROFILE=full` 并重启后，沿用下列独立工具。选择对应工具时去掉默认模式的分组字段。工作区快捷操作保留 worker_spawn 的 op=project。队列、核验、配置及记忆子操作保留各自的 op。管理操作直接传 params 里的字段。

- 查询使用 worker_list、worker_health、assistant_list、assistant_capabilities。
- 派单与等待使用 worker_spawn、worker_batch、worker_enqueue、worker_wait、worker_wait_any。
- 详情使用 worker_status、worker_events、worker_result、worker_usage、worker_diagnostics、worker_review、worker_verify。
- 追问和队列使用 worker_message、worker_queue。
- 状态与操作使用 worker_control、worker_pause、worker_resume、worker_retry、worker_cancel、worker_close、worker_compact、worker_checkpoint、worker_recover、worker_handoff。
- 管理使用 assistant_create、assistant_config、worker_permissions、worker_extensions、worker_components。
- worker_panel 和 worker_memory 保留原入口。
