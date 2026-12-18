# 安装、更新与回退

## 先保留可用环境

解压到新的空目录。2.0 会沿用已有任务库，首次安装的存储选择见下方。1.1.0 保留在 `%LOCALAPPDATA%\CodexWorkers`。工作台启动器优先打开已安装的插件缓存。不要把解压目录混入安装目录。主端已有任务、站点、密钥、检查点和回执保留在本机。

先核对每个活动任务，取回重要副本，保存检查点与任务编号，等待在途命令和投递回执。处于独立终端的任务应先在原终端确认消息。旧进程不会获得新版的执行前复核，不能强行从另一会话接管。本人安排好原任务停靠后，在设置中停止后台工作台，退出使用插件的客户端，再安排更新。

本版使用工作台协议 35。请在插件目录的 `modules.json` 核对。由旧协议升级时请整体更新，不能只替换页面。更新后在原任务「运行与恢复」页核对最后保存的工作副本、任务编号和队列，必要时由本人确认按快照重建。若操作结果未知，请勿重发。旧受限客户端策略缺少站点与模型绑定时，按[授权指南](clients/README.md)重新预览并确认。

若很早的安装缺少当前所需的运行文件，更新会停止。保留新旧两个完整包及任务数据。由本人从旧包核对并注销插件，再从新包执行 `Install` 和 `Check`。旧的离线参数不启动正式任务。

新版支持指定文件清单。旧版会将这类工作区显示为未授权，以免误读整份目录。主端插件和工作台请一起更新，旧版中不要重新授权同名项目。

## 核对实际入口

新版管理脚本核对本地市场、缓存、版本和 MCP 的启动命令、参数及目录。若 `Install` 提示有同名 MCP，或 `Check` 未通过，可在本机执行 `codex mcp get relay-workers-v2 --json`。正确的启动方式为 `node server.mjs`，工作目录为当前 `CODEX_HOME` 下的 `plugins\cache\relay-local-v2\relay-workers\2.2.1`。手动添加的同名配置可能优先于插件，需先由本人核对来源。不要公开命令的完整输出，其中可能含有本地路径、环境变量和认证信息。

## 从其他版本升级到 2.2.1

已安装插件的用户请先保存任务并退出相关客户端，备份本地配置和任务数据。管理脚本会核对准确版本，请保留两个版本的完整目录。先在旧包目录运行 `.\manage.ps1 -Action Remove`，再在新包目录运行 `.\manage.ps1 -Action Install` 和 `.\manage.ps1 -Action Check`。注销插件会保留本地任务、凭据和隔离镜像。只使用解压版的用户可在新目录打开工作台。

## 同版本更新或恢复运行文件

在已核验的新包根目录打开 PowerShell 7。下列操作使用本机 Codex CLI，支持 `codex.exe` 和 npm 的 `codex.cmd`。

~~~powershell
.\manage.ps1 -Action Check
.\manage.ps1 -Action Update
.\manage.ps1 -Action Check
~~~

第一次检查会将新包与已安装文件比较，有版本差异时可能提示未通过。更新前请确认软件来源和已有安装的完整性。Update 核对安装入口与清单。可迁移旧版试用文件和 MCP 等待时限。已有文件完整性异常、目录含链接或清单结构改变时会停止。清单结构变更需在安排好现有会话后，用原包注销旧插件，再从新包重新安装。

更新前会把已安装的市场副本和插件缓存备份到 `CodexWorkersV2\runtime-backup-日期-时间-毫秒`。恢复时在 2.0 包根目录运行以下命令，将备份名替换成 Update 实际输出的名称。

~~~powershell
.\manage.ps1 -Action RestoreRuntime -Name 'runtime-backup-20261215-123456-789'
~~~

RestoreRuntime 校验指定备份中的插件缓存，用它恢复市场副本和缓存，并为替换前的运行文件再留一份备份。恢复后可从对应旧包目录运行 Check。保留与该版本匹配的安装包和说明。恢复运行文件不会回退数据库、任务、用户配置或 WSL 镜像。

使用 `RELAY_WSL_DISTRO` 可指定 Ubuntu 发行版，未设置时使用默认发行版。SetupSandbox 在所选 Ubuntu 的 `~/.local/share/relay-workers-v2` 中构建独立镜像。构建与组件更新使用同一把锁。CLI 安装、隔离环境和终端自检都通过后才切换 `current`。已有镜像保存为 `previous`。如需恢复上一个镜像，待已有任务保存后，从 2.0 主端调用 `worker_components`，参数为 `{"action":"rollback"}`。等待构建结束并用 `{"action":"check"}` 确认环境。再次运行 SetupSandbox 会按选定的组件组重新生成镜像，额外安装的组件按需重新添加。

## 切回 1.1.0

1. 保留原版安装目录、数据和独立回退包。先从旧版包目录执行 `.\manage.ps1 -Action Check`。若旧版还未安装，请用旧版说明在独立目录核验并安装。旧版本只使用它自己的数据、配置与启动脚本。
2. 确认旧版可用后，按需从 2.0 包目录执行 `.\manage.ps1 -Action Remove`。这会注销 2.0 插件和市场，保留任务、凭据和隔离镜像。
3. 重新打开主 Codex，从 1.1.0 目录启动旧工作台，检查原任务列表和配置。2.0 新建任务不会自动写回 1.1.0。管理脚本修改 Codex 配置前会在 CODEX_HOME 下备份已存在的 config.toml，备份也应作为私人资料保护。恢复时请核对其他插件后续变更，避免用旧备份整体覆盖。

## 从 1.1.0 导入只读归档

请使用用户单独准备的静态副本。保留原任务和运行中的旧会话。导出位置应独立于 CodexWorkers 和 CodexWorkersV2，不含密钥、账户文件、链接或锁。根目录放旧版有效的 profiles.json，secret 只能是旧版环境变量名。仅导入配置时可省略 jobs。

每个 jobs/<任务 UUID>/ 保留 task.json、snapshot.json 和可选 events.jsonl。SDK 成果放在任务目录，终端成果按原布局放在 turns/<轮次>/。保留 manifest.json 及相应 files/、tests.json、changes.patch。只归档识别的文件，忽略任务记录中的绝对路径。单批上限 128 MiB 和 20,000 个文件，可按任务分批。

在 2.0 插件目录运行。下例中的目录、编号和 UUID 按实际值替换。

```powershell
node ./server.mjs legacy inspect "./v1-export"
node ./server.mjs legacy import "./v1-export"
node ./server.mjs legacy list
node ./server.mjs legacy verify "<归档编号>"
node ./server.mjs legacy show "<归档编号>" "<任务 UUID>"
```

inspect 只检查导出副本。import 在 V2 数据库内加密归档并逐文件回读，同一批内容复用相同 archive 编号。请核对两次返回的 archive 和 config_sha256。verify 检查归档完整性，show 显示经脱敏的任务与答复。checked 统计已核对长度与哈希的成果文件，missing 表示旧版未保存原文件，patches_unverified 表示未能重建核对的补丁批次。旧版没有完整的签名清单，检查结果只说明记录间的一致性与导入后字节完整性。历史测试结果需另行验收。

历史配置不会启用，历史任务不能启动，命令和补丁不会执行。若需回退，保留 V2 数据，使用原 1.1.0 插件和原数据目录。旧版文件请使用自己的备份。安装和切换由用户决定。

## 保存位置与凭据

首次在 Windows 启动工作台或 MCP 时，Relay 优先使用 `D:\CodexWorkersV2`。D 盘须为本机固定磁盘，目标须为空、权限可保护当前用户数据，且至少有 64 MiB 可用空间。条件不符时使用 `%LOCALAPPDATA%\CodexWorkersV2`，不接管已有文件夹。已有数据或已选位置会继续使用原目录。首次选址只影响任务数据，导入工作区不会移动项目原件。

工作台「设置 → 保存位置与 WSL」可预览目标目录、容量和文件数。先让活动助手保存并结束，再确认迁移到独立的空目录。任务库、jobs、inbox、已核对的输入清单、快照、成果、网关与监测记录随任务数据迁移。原目录保留，验证新目录后再由本人安排归档。新盘断开时须接回，程序不会悄悄回写默认盘。

本机设置、插件注册、客户端授权与加密保护信息仍在 `%LOCALAPPDATA%\CodexWorkersV2`。DPAPI 凭据始终在 `%LOCALAPPDATA%\CodexWorkerVaultV2`。任务目录不能单独用作跨机器恢复包。切换任务目录不会搬迁 WSL 虚拟磁盘，助手共用所选发行版的只读镜像。大容量构建前请确认发行版实际安装在目标盘，设置页提供新发行版路径命令预览。

通用模板不包含预设站点。旧版 2.0 通过 `Update` 升级时，如果本机还没有 profiles.json 而旧安装模板含有站点，会先保留一份本机配置。已存在的本机 profiles.json 不会被覆盖。直接解压使用且依赖旧模板时，请在覆盖之前备份旧 profiles.json，并在没有本机配置时将它放入上述本机设置目录。

## 只迁移助手的文字配置

在「独立助手 → 技能与 AGENTS.md」导出已勾选内容，在目标电脑对应助手导入 `relay-instructions.json`，核对站点后保存。导出文件为明文，详见[技能迁移](EXTENSIONS.md)。站点凭据、项目目录和自动开始授权在目标电脑单独配置。
