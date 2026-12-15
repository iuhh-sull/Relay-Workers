# 独立核对、更新和回退模块

本工具维护已安装的 2.0.0 本地市场和插件缓存。支持两个模块。先保留当前包，另在新目录完整解压经本人核对的候选包。使用本机 PowerShell 7 和 Node.js 24 或更高版本。演练只用解压包时，无需安装或运行更新。

| 模块名 | 更新的运行文件 | 生效方式 |
|---|---|---|
| panel | 插件的 `panel/`，含页面、样式、脚本和终端前端 | 先保存草稿，归还接管并等任务保存。更新后重新打开工作台并强制刷新 |
| client | 插件的 `client.mjs`，供可选的受限 MCP 和本机 API 使用 | 等待在途回执，关闭旧连接。在调用程序里重启对应的 stdio 进程或 Node 进程 |

核心、正式入口、演练入口、WSL 桥接、签名依赖和插件注册仍随完整运行包交付。WSL 镜像和组件的维护见 [迁移指南](MIGRATION.md)。原有 1.1.0 安装与回退包继续保留。

## 先查版本和可更新范围

在**与当前安装核心一致**的解压目录下，以普通用户身份运行。把候选路径改为本机目录。解压目录和候选目录都应保持原状。不要往里面放自建脚本、策略、日志、备份或压缩包。

~~~powershell
$Candidate = 'D:\Relay\候选包'
.\Maintain-Module.ps1 -Action Inspect | ConvertTo-Json -Depth 8
.\Maintain-Module.ps1 -Action Check | ConvertTo-Json -Depth 8
.\Maintain-Module.ps1 -Action Plan -Module panel -From $Candidate | ConvertTo-Json -Depth 8
~~~

- `Inspect` 只检查当前完整解压包，不要求已安装。返回核心版本、Node 最低版本，以及每个组件的版本、依赖、协议、文件数和内容 SHA-256。相同版本号下也可据此辨别不同构建。
- `Check` 校验已安装市场与缓存是否一致，`packageMatches` 表示当前解压包的插件和已安装版本是否完全相同。权限、插件启用状态与 MCP 登记另用原有 `manage.ps1 -Action Check` 核对。
- `Plan` 校验候选包并计算仅替换所选模块后的文件差异，不改运行文件。先核对 `previous`、`next`、`changed`。更新还会重建 `modules.json` 和插件的 `SHA256SUMS`。空差异表示无需替换。

插件根目录的 `modules.json` 定义第一版清单格式。每个模块的 `requiresCore` 须与安装的核心版本完全一致，`protocol` 须与对应 `protocols` 一致。面板使用工作台协议，客户端使用任务授权范围协议。维护工具核对模块对应的协议、Node 依赖、插件文件集合、第三方声明和注册清单，另用 Node 做候选脚本语法检查。旧包缺少清单、文件集合增减、协议变化或注册变更时，应按 [迁移指南](MIGRATION.md) 走整包迁移。

## 应用一个模块

更新前确保维护窗口内没有其他部署、清理或安装操作。脚本不会停止进程。浏览器可能在替换期间读到不同版本的页面资源，主端和客户端中已加载的代码也会继续运行。建议在已有任务完成并核对待发消息后进行。请勿在操作中途断电、强退或启动另一种安装器。

~~~powershell
$Change = .\Maintain-Module.ps1 -Action Update -Module panel -From $Candidate
$Change | ConvertTo-Json -Depth 8
if ($Change.effective) {
    & (Join-Path $Change.effective 'manage.ps1') -Action Check
}
~~~

更新客户端时将 `panel` 改成 `client`。新版本不会自行改写客户端配置。生成配置时指定的路径如果仍指向某个解压包，客户端就会继续使用那份入口。要选用此次更新的版本，可从 `$Change.effective\plugins\relay-workers\client.mjs` 重新生成片段，确保策略绝对路径与模式仍为本人原先核对过的值。详见 [多客户端配置](clients/README.md)。

工具在 `%LOCALAPPDATA%\CodexWorkersV2\module-backup-<UUID>` 保留替换前的 `source` 和 `cache`、维护记录 `record.json` 及组合后的完整包 `effective`。先回读并核对两份备份和有效包，再逐文件替换市场与缓存。替换前检查目标文件是否变化，最后整体验证。一次维护操作由独立的 `module-maintenance.sqlite` 写锁串行化。其他安装器不会取得这把锁，操作时间应错开。

请保留输出中的 `backup` 和 `effective`。后者包含与更新后插件完全一致的清单和管理脚本。原包与候选包仍保持原样。混合使用两个兼容构建时，旧包或候选包里的完整版本检查可能提示差异，请用此次返回的 `effective` 目录进行核对。组合包沿用当前包的管理文件和说明，另请保留候选模块对应的说明。每次有变更的更新都会新增两份插件备份和一份组合包。校验和仅用于核对字节内容，包的可信来源需本人确认。

## 单独回退

在当前有效包根目录执行。用真实的备份名称替换示例。

~~~powershell
$Undo = .\Maintain-Module.ps1 -Action Rollback -Backup 'module-backup-00000000-0000-0000-0000-000000000000'
$Undo | ConvertTo-Json -Depth 8
if ($Undo.effective) {
    & (Join-Path $Undo.effective 'manage.ps1') -Action Check
}
~~~

按所选模块最近一次变更的顺序回退。回退只替换原记录指向的模块，保留其他模块的后续更新，并再次备份当前版本。例如先更新面板、再更新客户端，可以只回退面板。完成后按上表重新打开对应进程。安装配置、策略、用户凭据、任务、队列、数据表与 WSL 镜像均保持不变。

## 处理失败和中断

- 校验失败时先检查解压是否完整、是否存在链接或多余文件、清单与安装版本是否对应。不要自行改校验值绕过检查。
- 普通写入或最终校验失败时，工具按相反顺序恢复已替换的文件，再核对两份安装。收到「已校验回退」后检查当前版本即可。
- 仅在进程中断或明确提示恢复时使用 `Recover`。确认其他维护进程已结束，核对刚刚建立的备份目录、`record.json` 的模块、前后清单摘要和备份时间。执行 `.\Maintain-Module.ps1 -Action Recover -Backup 'module-backup-实际编号'`。此命令将该次未完成替换涉及的安装文件恢复到操作前状态。每个文件必须与备份中的前版或后版完全一致。若检测到新的独立改动，将停止并保留现场。正常版本回退用 `Rollback`。
- 工具离线工作，不探测真实站点，不发起推理，不重载运行中的会话。升级后宜先核对本地清单和演练流程，再由本人决定是否启用正式服务。
