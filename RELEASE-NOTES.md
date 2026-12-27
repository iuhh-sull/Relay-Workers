# Relay Workers v2.7.0

这次更新让主端更容易协调多个助手。你可以在工作台查看协作留言，在多个任务同时完成时一次获知哪些成果可以收取。

## 主要变化

- **定向群发**。可信主端可以用 `post_many` 把一条短摘要分别发给 2–8 个符合条件的任务。每个收件方只能看到发给自己的那份。任一收件方不符合条件时，整批都不会发出。
- **工作台协作板**。打开任务即可查看有权读取的收发记录，支持刷新和翻页。留言不会自动进入终端或唤醒任务，需要继续工作时仍由主端发送追问。
- **多任务等待**。`worker_wait` 保留首个任务的回执，并用 `also_ready` 列出其他就绪任务。按事件等待时，这个列表也会提示有新进展的任务，主端可以按任务分别核对和收取。
- **收取和核验**。无工作区、无导出清单的文字任务首次查看摘要更快。项目文件检查与写回仍走隔离线程。核验回执可按命令序号提示缺失、过期或失败的证据。
- **重试提示**。工作台区分请求、模型和站点的等待原因。等待恢复探测时不再显示不确定的重试倒计时。默认重试策略和授权范围保持不变。

## 下载和升级

下载 [Relay-Workers-2.7.0.zip](https://github.com/iuhh-sull/Relay-Workers/releases/download/v2.7.0/Relay-Workers-2.7.0.zip) 和 [SHA256SUMS](https://github.com/iuhh-sull/Relay-Workers/releases/download/v2.7.0/SHA256SUMS)。在下载目录用 PowerShell 执行下列命令，结果应为 `True`。

```powershell
(Get-FileHash -Algorithm SHA256 -LiteralPath .\Relay-Workers-2.7.0.zip).Hash -eq 'bd2a77ff6725bf6386482b17214dda17aea08f2e1a7f67cabf8eeb638688d7bd'
```

将安装包完整解压到新的空目录，保留 `.agents` 等隐藏目录。工作台协议仍为 `44`，受限客户端协议仍为 `1`。

- 首次安装请运行 `一键安装.cmd`。
- 从 2.6.0、2.5.0、2.4.x 或 2.3.1 升级时，请先保存任务、备份重要数据，退出旧工作台后台和相关 Codex 窗口，再运行新目录中的 `一键升级.cmd`。升级后重新打开 Codex。
- 回退前请确认备份与已安装版本匹配。详细步骤见[升级与回退](release/MIGRATION.md)。

---

# Relay Workers v2.6.0

本版改进了项目同步、冲突处理和多助手协作。工作台协议维持 `44`，受限客户端协议维持 `1`。

## 下载和升级

下载 [Relay-Workers-2.6.0.zip](https://github.com/iuhh-sull/Relay-Workers/releases/download/v2.6.0/Relay-Workers-2.6.0.zip) 和 [SHA256SUMS](https://github.com/iuhh-sull/Relay-Workers/releases/download/v2.6.0/SHA256SUMS)。GitHub 自动生成的源码包供开发者使用。

在 PowerShell 中核对安装包，结果应为 `True`。

```powershell
(Get-FileHash -Algorithm SHA256 -LiteralPath .\Relay-Workers-2.6.0.zip).Hash -eq '9467a788e0e03201e3e7cf3d325a4d6c4878f10a0e1ae88eb044dfd89b14711c'
```

将安装包完整解压到新的空目录，保留 `.agents` 等隐藏目录。

- 首次安装请运行 `一键安装.cmd`。
- 从 2.5.0 升级请先保存任务，退出旧工作台和相关 Codex 窗口，再运行新目录里的 `一键升级.cmd`。备份和回退条件见[升级与回退](release/MIGRATION.md)。

## 主要变化

- 从空目录开始项目。助手在后续操作时可获取授权范围内的本机改动，受保护的内容保留在本机。
- 开启按命令写回后，助手完成命令并通过同步检查即可提前写回。普通测试失败时暂停该批写回。双方改到同一处时保留本机内容，交由用户处理。写回和撤销都会核对文件版本。
- 可信主端可以在同一信任范围内代发协作短消息。消息保留在协作板，不自动进入终端或唤醒任务。
- 工作台和主端回执区分等待唤醒、排队、执行、重试与成果收取。收取回执增加分段耗时，便于定位长时间等待。
- 修复工作台残留启动锁和失效进程标记引起的启动问题。显式开启连续重试后，新终端的 CLI 流空闲时限延长到 15 分钟，默认重试策略保持不变。

长命令仍需等到命令结束才会写回。连续重试遇到更长的静默仍可能中断。更改重试模式后，CLI 空闲时限在下次创建或替换终端时更新。整机重启和长时间公网断线后的自动恢复仍待验证。

---

# Relay Workers v2.5.0 发版说明

Relay Workers 2.5.0（工作台协议 `44`、受限客户端协议 `1`）合并了 2.4.2 稳定性修复与 2.5.0 的同步、隐私核对和可撤销合并能力。原项目留在本地，只把筛选过的文本或独立副本放进 WSL2 隔离容器里执行。

## 下载与完整性核对

请下载正式安装包及配套的 SHA256SUMS。GitHub 自动生成的源码包供开发者使用。

| 文件名 | 大小 | 包内文件数 | SHA-256 |
|---|---|---|---|
| `Relay-Workers-2.5.0.zip` | 2,471,571 B | 70 | `da95e0e2344a420a8bb54c3bc23d3fd3687da7740c7716b62bcac7bad5142dbd` |

下载后请在 PowerShell 7 中核对压缩包摘要，再完整解压到新的空目录（保留 `.agents` 等隐藏目录），对照包内 `SHA256SUMS` 与脚本语法检查：

```powershell
(Get-FileHash -Algorithm SHA256 -LiteralPath .\Relay-Workers-2.5.0.zip).Hash -eq 'da95e0e2344a420a8bb54c3bc23d3fd3687da7740c7716b62bcac7bad5142dbd'

# 进入解压后的新目录执行：
Get-Content -LiteralPath .\SHA256SUMS | ForEach-Object {
    $hash, $file = $_ -split '  ', 2
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash -ne $hash) { throw "文件不一致 $file" }
}
node.exe --check .\plugins\relay-workers\server.mjs
node.exe --check .\plugins\relay-workers\client.mjs
```

## 2.5.0 更新内容

- **敏感行本地核对与香农熵补充检测**：副本交付前在本机工作台以纯文本展示待核对的敏感行，默认跳过，可逐文件选择原样带入（仅对本次确认生效）；在既有正则与豁免体系基础上补充高危赋值键右侧的受控香农熵检测，降低非标私有密钥漏检且保持低误报；外部助手返回附加 `content_trust: "untrusted_worker_output"` 元数据。
- **工作区同步、三方/逐块合并与可撤销回写**：「同步工作区」自动刷新助手未改过的文件，双方都改过时保留副本、不自动传播删除；文本冲突支持在工作台「三方/逐块合并」无冲突自动三方合并或逐块选择（`copy` / `host` / `both`），并保持与整文件写回一致的按批逆序撤销和版本保护。
- **MCP 协议精简与标准增强**：默认 12 工具与完整 40 工具全量补齐标准 `ToolAnnotations`；`worker_discover(view="list" / "capabilities")` 默认返回精简摘要并过滤已结束旧单；主 `SKILL.md` 拆分为渐进式 `references/*.md` 降低常驻上下文开销；新增只读资源模板 `relay://job/{job_id}/result` 与 `/patch`。
- **大工程交互零硬截断与语义卡死软暂停**：交互任务 Token 提醒上限扩展至 10 亿并展示非缓存 Token 与缓存命中率，交互任务不做硬截断（SDK 后台任务仍按预算止损）；新增语义卡死检测（重复报错、交替乒乓、相同只读空转与无工具纯文本空转），命中时先提示再自动软暂停并保留完整现场，工作台顶部与「待处理」看板统一展示原因与插话恢复入口。
- **运维、磁盘治理与工作台打磨**：新增 `relay.cmd` 包装器支持 `disk`、`prune`（默认 Dry-Run，保护活跃/休眠/归档与被依赖任务）和 `doctor` 一键诊断；`manage.ps1 -SyncAntigravity` 支持安全同步 Antigravity 技能文件（不碰 `mcp_config.json`）；工作台新增环境诊断（Doctor）汇总、磁盘 Dry-Run 面板、依赖 DAG 拓扑视图与多项样式/窄屏/双语修复。
- **任务继承、历史分层与稳定性修复（含 2.4.2）**：通过 `worker_run({inherit_from: job_id, ...})` 分出新任务时，继承来源的只读限制、文件范围、撤销记录和未核验状态；SDK 普通与流式响应仅含空白时不再标为成功，补充结构化 `reason_code` 与算力降级告警 `compute_warnings`；回退前建议备份任务数据，详见 [迁移说明](release/MIGRATION.md)。

## v2.4.1 历史发版说明

Relay Workers 2.4.1 是面向 Windows + WSL2 的外部 AI 助手隔离工作台与 MCP 调度层。原项目留在本地，只把筛选过的文本或独立副本放进 WSL2 隔离容器里执行，结果默认留在任务库（开启自动合并后可写回无冲突文件）。

## 下载与完整性核对

请下载正式安装包及配套的 SHA256SUMS。GitHub 自动生成的源码包供开发者使用。

| 文件名 | 大小 | 包内文件数 | SHA-256 |
|---|---|---|---|
| `Relay-Workers-2.4.1.zip` | 2,400,760 B | 66 | `3f864f9f7b0a43e5f11ad64f4351fd56fe2b23ee66884fa6ab487547cd20f969` |

下载后请在 PowerShell 7 中核对压缩包摘要，再完整解压到新的空目录（保留 `.agents` 等隐藏目录），对照包内 `SHA256SUMS` 与脚本语法检查：

```powershell
(Get-FileHash -Algorithm SHA256 -LiteralPath .\Relay-Workers-2.4.1.zip).Hash -eq '3f864f9f7b0a43e5f11ad64f4351fd56fe2b23ee66884fa6ab487547cd20f969'

# 进入解压后的新目录执行：
Get-Content -LiteralPath .\SHA256SUMS | ForEach-Object {
    $hash, $file = $_ -split '  ', 2
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash -ne $hash) { throw "文件不一致 $file" }
}
node.exe --check .\plugins\relay-workers\server.mjs
node.exe --check .\plugins\relay-workers\client.mjs
```

## 2.4.1 更新内容

- **主端命令行入口 `relay.mjs`**：新增 `node .\relay.mjs`（以及 `node server.mjs cli`），支持 `run`、`wait`、`ask`、`collect`、`result`（分段续读）、`events`、`list`、`status`、`retry-mode` 与 `stop-retry`，与 MCP 共用任务和授权，无需打开浏览器即可全流程编排。
- **持续重试模式（`retry_mode: "continuous"`）**：支持在站点、新建任务、MCP 与 CLI 设置每轮 5 次退避重开的持续重试，可随时 `stop-retry` 保留终端或改回有限次/关闭；鉴权失败与额度耗尽时自动停下并保留原因。
- **流中断续传与工具片段冲突优化**：上游工具片段冲突时优先采用完整终帧，读不到工作区外路径时直接将错误反馈回原会话以便继续追问。

## 2.4.0 更新内容

- **Windows 一键安装 / 一键升级 / 一键回退**：新增 `一键安装.cmd`、`一键升级.cmd`、`一键回退.cmd`（`Install-Relay.ps1`、`Switch-RelayVersion.ps1`），自动校验基础镜像、注册插件并支持版本切换与回退。
- **四档场景化权限预设**：新增「只读审查」「标准开发」「高自主开发」「All Allow · 副本内全开」（支持 `preset:"all_allow"`），按场景一次配置工作区 CLI、软件源依赖、公开搜索、GPU、原生子代理协作与持久开发。
- **GPU 算力、工具镜像与 Cycles 渲染**：新增 `release/COMPUTE.md`、`release/IMAGES.md`、`release/RENDER.md` 及沙箱 GPU 运行时、镜像管理与 Blender/Cycles 渲染管线。
- **原生子代理协作树与工作台增强**：新增原生多代理协作树（`agent-tree.ts`）、导入目录树（`import-tree.ts`）、实时变更预览（`change-preview.ts`）、执行阶段与任务资源面板（`execution-phase.ts`、`task-resources.ts`）；完整 MCP 模式扩至 40 工具（默认保持 12 精简工具），终端与历史快照跟随工作台主题。

## 2.3.1 更新内容

- **三大极简工作流 MCP（12 精简 / 38 完整工具）**：新增 `worker_run`（指定目录和目标一键登记并自动启动）、`worker_continue`（原任务接续并自动带入新增文件）与 `worker_collect`（成果检查与收集）。
- **持久多阶段开发与高自主恢复**：新增 `persistent.ts` 与 `recovery-auto.ts`，默认在原站高自主恢复；离线任务从可用检查点重建，送达不明的旧消息保留回执并在顶部恢复流引导处理。
- **可选项目级自动合并**：成果默认保留在任务库；开启「自动合并到本机项目」后，授权内无冲突的新增与修改可写回本机，存在代码冲突时自动暂缓。
- **资源存储复用与副本进度**：新增 `asset-store.ts` 与 `copy-progress.ts`，减少大工程重复复制并提升存储与迁移体验。

## 2.2.7 更新内容

- **隔离进程内 JS 动态工具编排**：隔离副本命令设为免逐条审批时，`functions.exec` 在隔离进程运行 JavaScript（`src/permissions/native-program.ts`），支持动态工具参数、数组方法与异常处理；等待与终止保留原生入口，内部启动不再显示成用户命令。
- **并行读取与命令调度**：支持通过 `Promise.all` 并行执行独立命令和文件读取（每单元最多同时处理 8 个请求）；写入、编辑和补丁工具自动按顺序串行执行，逐条审批、只读和写入模式沿用原有安全校验。

## 2.2.4 更新内容

- **跨版本平滑升级接续**：新增 `src/application/desk-upgrade.ts`，用新版工作台打开原任务照常发消息即可。兼容的旧终端会等本轮答复完成、保存并核对现场，再由新版按原任务编号无缝接续；已休眠或保存结束的任务可直接接续。
- **通知、队列与工作区同步完善**：优化升级接续提示（`notifications.ts`）、主端 `agent-message` 投递与队列处理，以及工作台动作与工具状态。

## 2.2.3 更新内容

- **「信任并一键导入」工作区**：已筛选好的项目可在「导入工作区」或「项目设置」开启「完全信任此工作区」，自动带入范围内的 `AGENTS.md`、`MEMORY.md`、规则与技能；取消勾选即可随时恢复手动逐项挑选。
- **动态多步本地操作**：新增 `src/runtime/dynamic-steps.ts` 与 `src/permissions/dynamic-code.ts`，在「副本内执行」+「自动开始」且支持原生命令的工作区中，助手可根据上一步结果连续推进多步本地操作。
- **改完设置后平滑续聊原任务**：工作区授权发生变化时，可直接启动原草稿或在原会话继续发送消息，沿用已保存的隔离副本。

## 2.2.2 更新内容

- **工具调用活动折叠摘要**：在「终端」与「对话」中展示类似「读取 ×2 · 写入 · 执行命令」的折叠摘要，展开即可查看工具名、文件路径或命令摘要以及执行状态。
- **紧凑终端视口优化**：新增服务端终端视口适配（`src/terminal/viewport.ts`），改善紧凑布局下的终端渲染与交互体验。

## 2.2.1 更新内容

- **主 Agent 自主分工与续聊**：在已授权的 `auto` 或 `commands` 项目里，主 Agent 可按任务自主选择 `access`（`read` / `write` / `exec`）和 `network` 权限、并行派单，并在原会话直接追问或接续。
- **指定文件清单记忆与按单收窄**：通过 `selected_files` 首次导入工作区时会记住清单（`files_only=true`），后续复用仅带入指定路径，并支持按单进一步缩小范围。
- **项目级公开搜索开关**：新工作区默认关闭公开搜索；已脱敏或非敏感项目可在「项目设置」勾选「允许公开搜索」，已有任务可在「本次工具」单独开启（沙箱命令仍保持断网）。

## 2.2.0 更新内容

- **边做边聊与接管到本地 CLI**：运行中可直接在终端下方按 Enter 实时补充要求，或选择「答复后发送」「仅排队」；点「接管到本地 CLI」可在系统终端窗口连接同一个隔离会话。
- **原任务接续与同步工作区**：在原任务内点「同步工作区」追加新文件并保留同名成果（不写回本机原目录）；休眠或保存结束后可直接追问，已用完的限额支持在工作台按需上调。
- **主端协同与可靠恢复**：自动项目支持主端同步、追问和查询送达回执；命令未返回时保留等待编号，工具调用异常以失败回执交回助手；缺少真实执行回执时可在工作台核对副本后继续，旧命令不会自动重放。
- **大工程性能与增量刷新**：降低中间检查点频率，复用未改动文件元数据，复制、打包与休眠校验移至后台线程；运行中详情页改用增量刷新。
- **副本看图与工具增强**：支持让助手查看副本内的 PNG/JPEG/WebP/GIF 图片（自动去元数据并受读取权限控制）；支持授权工具清单与静态命令分组按序执行，混合回执优先局部遮蔽。

## 2.1.3 更新内容

- **服务端实时终端屏幕状态（协议 33）**：引入 `@xterm/headless` 与 `@xterm/addon-serialize`（`src/terminal/live-screen.ts`），服务端维护实时终端屏幕快照，切换页面或重连时无损恢复终端画面。
- **文件筛选进度条与副本报告**：新增 `file-progress.ts`、`copy-report.ts` 与 `binary-scan.ts`，直观展示大工程文件扫描进度、二进制/3D 素材处理明细与跳过原因。
- **大工程素材与项目技能带入**：在「管理工作区 → 项目设置」支持切换大工程档位并勾选「带入项目技能」，检查忽略规则后预览保存；同步增强检查点身份校验。

## 2.1.2 更新内容

- **工具声明域与中转站命名空间兼容**：新增 `declarations.ts` 严格区分 `box` 方法、`code-mode` 入口与托管检索工具域，并兼容部分 OpenAI Responses 中转站省略或拼接 `functions` 命名空间导致的工具匹配异常。
- **原生终端与历史快照纯黑背景**：实时 WebSocket 终端与历史快照统一使用纯黑背景，提升长时间阅读对比度，并优化终端、快速开始与工具状态栏细节。

## 2.1.1 更新内容

- **Codex 原生命令执行**：在允许直接执行的交互任务中自动启用官方 `unified_exec`（`exec_command` 与 `write_stdin`），通过受控 `$RELAY_TASK_SHELL` 入口校验工作目录与参数，同时保留逐条命令审批模式下的结构化 `argv` + `.rules` 机制。
- **官方 `apply_patch` 引擎**：读写副本交互任务启用官方 `apply_patch` 引擎修改文件。
- **工作台「本次工具」状态展示**：实时展示当前会话中原生命令与 `apply_patch` 的可用状态与中英文文案。

## 2.1.0 更新内容

- **项目工作区导入与按项目复用**：首页新增「导入工作区」和「管理工作区」，选定目录、助手、站点、权限预设与核验方式后，后续同一项目可直接复用，支持自动开始、仅命令前确认或每单核对；支持 `worker_spawn(op="project")` 预填目录及待确认草稿直接补绑。
- **项目副本容量三档**：在「项目设置 → 副本容量」提供标准、大工程（最多 10,000 个文件、单文件 8 GiB、合计 16 GiB）和自定义三档，大工程优先保留代码并跳过超限文件。
- **已答复会话立即释放并发槽位**：会话答复后立刻让出上游模型并发额度，空闲终端默认 10 分钟休眠，支持运行中动态调整预算和空闲休眠时间。
- **原生终端增强**：终端配色随亮/暗主题自适应，支持 `/`、`/skills`、`$` 与 `/model` 快捷操作，以及通过「任务设置 → 本次设置」热切授权模型。
- **本机 Magpie 自动启动**：已登记的本机 Magpie 可随 Relay 自动拉起（不改写外部配置），其他本机网关继续由用户自行启动。
- **独立助手技能与指令迁移**：在「独立助手 → 技能与 AGENTS.md」支持单独编辑每条说明与 `SKILL.md`，并按勾选项导出明文 JSON 迁移包（不含密钥）。
- **新装数据目录优化**：新装默认优先使用 `D:\CodexWorkersV2`（不可用时回退 `%LOCALAPPDATA%\CodexWorkersV2`），已有老目录保持原位不动。
- **模块化中英文界面**：将管理、项目、任务与助手说明等文案拆分为独立 i18n 模块，覆盖全部 2.1.0 新增页面。

## 2.0.4 更新内容

- **全英文工作台 UI 补全**：补齐约 480+ 条静态中英映射与 50+ 条动态规则，完整覆盖待确认发送核对卡片（`Task scope`）、新建任务弹窗（`New task`）、登记新站点弹窗（`Register new site`）、任务看板（`Board`）、`↻` 自动重试倒计时与状态抽屉。
- **英文任务自动匹配英文系统 Prompt**：任务正文不含中文时，后端自动输出等价英文角色与安全约束指令；中文任务保持原有中文不变。
- **更新英文版 README 截图**：补充 4 张全新全英文脱敏工作台截图（主界面安全审查、新建任务副本核对、回环网关登记、任务看板）。
- **包含 2.0.2 / 2.0.3 全部能力**：双击 `打开子代理工作台.cmd` 内置 `-ExecutionPolicy Bypass`、`manage.ps1` 兼容 Windows `\\?\` 路径、中英文一键切换与已结束会话的归档/回收站/永久删除管理。

## 从源码构建

使用 Node.js 24、npm 和 Python 3，在 Linux 或 WSL 中从源码根目录执行以下命令。构建产物在 dist 目录，不需要配置模型密钥。

~~~sh
npm ci
npm run package
npm run test:release
npm test
~~~

## 2.0.1 正式版主要变化

### AI 调用与 MCP

- `relay-workers-v2` 默认收敛为 9 个工具（`worker_discover`、`worker_spawn`、`worker_wait`、`worker_inspect`、`worker_message`、`worker_control`、`worker_panel`、`worker_admin`、`worker_memory`）。旧客户端若需沿用 35 个独立工具，在启动环境设置 `RELAY_MCP_PROFILE=full` 并重启即可。
- `relay-restricted`（`client.mjs`）正式入口统一要求 `--mode live`。除绑定单一已有任务（策略 v3）外，新增 `--bundle` + `--copy read|write|exec` + `--command-review` 预设（策略 v4），可通过 `--expect-copy` 绑定审核过的材料包摘要与单一站点模型，禁用公开检索、自动切站和递归派单。
- 按当次任务权限动态装配 `box` MCP（`list_files`、`read_file`、`edit_file`、`write_file`、`run`），支持静态参数解析与 `106` 项官方 CLI `0.177.4` 配置兼容分类。

### 工作台体验

- 移除早期离线演练入口，安装包不再预置任何模型站点。界面改为 4+1 结构：左侧提供「工作台」「任务看板」「调度队列」「独立助手」四个视图；会话区改为「对话」「变更与测试」「终端」「运行与恢复」四个工作区页签，右侧配「任务设置」抽屉与「当前状态」面板。
- 浏览器本机自动读取各级 `.gitignore`、`.relayignore` 与 `.relayprivacy`，并支持导入外部忽略文件和手写临时规则，按清单分段校验 SHA-256；单次副本上限提高到 500 个文件、单文件 32 MiB、合计 64 MiB。
- 非排队任务可在「新建任务」勾选「在这里核对并启动」直接预览放行。「变更与测试」支持单栏/双栏脱敏 Diff 对比与按轮次校验 SHA-256 的 `changes.patch` 下载；「终端」改用同源 WebSocket 实时推流，支持接管粘贴与 `Ctrl+Shift+F` 搜索；助手配置支持项目级覆盖与版本回滚。

### 沙箱与安全

- 交互任务在 WSL2 Ubuntu `amd64` 中运行固定版本与摘要的官方 Linux CLI `0.177.4`，结合 `systemd-run --user`、`bwrap`、Landlock ABI 3+ 与 `libseccomp2` 隔离执行。新增 2 / 4 / 8 GiB 三档内存和工作区容量配置，以及可选的沙箱内私有回环测试开关（需 Landlock ABI 4+，`127.0.0.1` 端口 `1040–65535` 或 `0`，不连通外网与宿主网关）。
- 在「副本内执行」开启逐条命令确认后，`box` 的 `run` 改收 `argv` 数组（1–256 项、总长 ≤ 32 KiB），不经 `/bin/bash`，可选用镜像内置的 `codex execpolicy check` 本地校验 ≤ 32 KiB 的 `.rules`，未命中自动规则的命令经 `UNIX SEQPACKET` 通道等本人在工作台放行（默认 300 秒，可调 1–3600 秒）。
- 本地记忆用 AES-256-GCM 密文与本机 HMAC 检索；项目说明（`.md` ≤ 32 KiB、单任务 16 项/64 KiB）经登记、启用、本人批准后带 HMAC-SHA-256 回执装配；站点密钥继续由 Windows DPAPI 保存在 `%LOCALAPPDATA%\CodexWorkerVaultV2`。

### 本机回环网关与多站路由

- 支持接入本机已启动的 Magpie（一键填入默认地址 `http://127.0.0.1:3425/v1`）、LiteLLM、Bifrost、Ollama 等 OpenAI Responses 流式服务，严格限制字面量 `127.0.0.1` / `[::1]` 与显式端口（1–65535），提供灵活路由与可选严格单站去向提醒、占位 Bearer 或 DPAPI 凭据。聚合网关默认最多补试 1 次，按模型隔离 429、503 和流中断冷却，目录单独计数。
- 新站点默认每站独立 2 席并发；直连任务可在工作台勾选 1–7 个备用直连站点并在助手上限保存 2–8 个默认候选（聚合网关与严格去向站点不参与）。新增默认关闭的「设置 → 连接监测」，支持每 10 秒心跳采样与可选公网对照（`nodejs.org`、`www.python.org` 的 `robots.txt`），结果只保存代号和统计到 `connection-monitor.sqlite`。

### 升级与迁移

- `Open-Workbench.ps1` 支持 `-Local` 从当前解压目录直接启动；新增 `Maintain-Module.ps1`，可在同核心 2.0.1 下对 `panel` 与 `client` 做离线 `Inspect` / `Check` / `Plan` / `Update` / `Rollback` / `Recover`；`manage.ps1` 支持 `RestoreRuntime` 恢复更新前运行文件；「设置 → 保存位置与 WSL」支持安全迁移任务库、副本与监测记录；`server.mjs legacy` 支持对 1.1.0 静态导出副本做加密只读归档与校验（单批 128 MiB、20,000 文件）。

## 升级提示

如果你此前安装过2.0.0 或早期试用版，请先在原工作台保存任务并停止后台进程，保留新旧两个解压目录，在旧包目录注销旧插件后再从新版目录安装并核对：

```powershell
& '<旧包目录>\manage.ps1' -Action Check
& '<旧包目录>\manage.ps1' -Action Remove
& '<新包目录>\manage.ps1' -Action Install
& '<新包目录>\manage.ps1' -Action Check
```

2.0.1 数据默认存放在 `%LOCALAPPDATA%\CodexWorkersV2`，原有 1.1.0 数据仍保留在 `%LOCALAPPDATA%\CodexWorkers`。只从当前新解压目录启动工作台界面（不走已安装插件缓存）时，先停掉原工作台后台再执行 `.\Open-Workbench.ps1 -Local`。详见 [MIGRATION.md](release/MIGRATION.md) 与 [MAINTENANCE.md](release/MAINTENANCE.md)。

## 历史实测范围与已知限制（对应下列旧版本）

- 2.0.1 版在隔离环境中通过 3 项发行包检查和 20 项基础测试，跳过 1 项需要 Windows 与 WSL 实机的测试。离线工作台首页返回 HTTP 200。
- **2.0.0 历史联测记录**　Linux 模拟环境自动化回归 `469/472` 通过（3 项条件跳过）；浏览器工作台与官方 Linux CLI `0.177.4` 联测 `22/22` 通过；正式包离线安装与回退 `6/6` 通过。
- **尚未在目标主机实测的范围**：Windows 真机部署与外层启动脚本、真实 WSL2 Ubuntu 镜像构建与运行、Windows DPAPI 真实凭据加解密、真实上游付费站点稳定性，以及真机 Magpie 与各第三方客户端的在线实际会话，均需在获授权的目标环境核对。当前版本暂不包含原生 Linux 或 macOS 后端。
