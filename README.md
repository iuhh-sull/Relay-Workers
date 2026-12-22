# Relay Workers

**2.5.0 本地候选**　核对敏感行时，原样带入只适用于这次确认的内容。审查员仍是只读。「同步工作区」中断后可再次同步，未核对文件暂缓写回。撤销一批后，同一版本会留在副本内。需要恢复写回时，在本机逐项点「重新应用」。升级或回退前请阅读[迁移说明](release/MIGRATION.md)。

给主 Agent 指定项目目录和目标即可。可信主端调用 `worker_run({folder:"D:/artwork",task:"检查模型并补测试"})` 会直接登记工作区，在隔离副本里自动开始。多站点时由主端按授权指定 provider。首次默认信任范围内的项目说明，允许在副本读写和执行，采用大工程容量，公开搜索默认关闭。仅授权部分文件时传 selected_files。请只给可信主端安装完整插件。

说“继续”时，主端调用 `worker_continue({job_id})`。整目录自动项目会在下轮带入新增文件，刷新助手未改过的文件。双方都修改时保留副本，不传播删除。工作台默认展示进度和对话，需要亲自操作时点「接管到本地 CLI」。离线任务从可用检查点重建。送达不明的旧消息会保留回执，明确继续后单独归档，避免重复投递。

2.5.0 可用 `worker_run` 启动、`worker_continue` 接续、`worker_collect` 核对成果。默认高自主恢复。按工作区开启自动合并后，授权内无冲突的新增和修改可写回本机。

**中文** | [English](README.en.md)

给 Windows + WSL2 用的外部 AI 助手隔离工作台和 MCP 调度层。

平时混用开源模型、本地网关、第三方 API 或中转站写代码时，光靠提示词很难拦住 Agent 乱翻整个仓库、误读 `.env` 或改到范围外的文件。Relay Workers 的做法很直接：**原项目始终留在 Windows 本机，只把你筛过的独立副本放进隔离的 WSL2 容器里给助手干活**，完事后拿回 `changes.patch` 和执行记录，由你自己决定要不要合。

![工作台主界面](docs/images/workbench-main.png)

## 为什么做这个

- **物理隔离上下文**：只交出选定目录和文件。小模型或开源模型少了无关代码的干扰，反而更守规矩，不会在 monorepo 里到处 grep 爆上下文。
- **原仓库零接触**：助手只在独立副本里读写或跑测试，默认只保存到任务库，开启自动合并后可回收无冲突文件。
- **按项目省心复用**：首次导入工作区时定好助手、站点、权限档位，后面同项目直接选了就能跑，支持自动开始、仅命令前确认，或每单核对。
- **主端和子助手分工**：可以挂到 Codex CLI / Antigravity 等主端做 MCP 派单，主力旗舰模型看架构和审查，把单测、重构、文档或第二意见交给更便宜的模型并行跑。

## 从命令行派单与追问

2.5.0 的主 Agent 可以直接用 MCP，或在解压目录运行 `node relay.mjs help`。已有站点和工作区时，运行 `node relay.mjs run "运行测试" --bundle demo`，用返回的任务编号执行 `wait` 或 `ask`。后台独立运行，命令返回后任务继续。默认答复预览最多 240 字，需要细节时再分段读取。[命令示例](release/README.md#主端命令行)

## 继续、继承或重新派单

| 目的 | 操作 | 取用的文件 |
|---|---|---|
| 让原助手接着做 | `worker_continue({job_id})` | 原任务副本。已授权的自动同步仍会在追问前运行。 |
| 从同一进度分出任务 | `worker_run({inherit_from:job_id,task:"核对改动"})` | 来源任务当前可核验的副本。只读任务仍是只读，原文件范围继续生效。 |
| 从本机当前版本开始 | `worker_run({bundle:"demo",task:"核对改动"})` | 按项目授权重新读取本机文件。 |

继承时如果命中敏感行，请在本机工作台为新任务核对。整项目可跳过该文件，精确清单必须完整。核对期间来源答复或文件发生变化时，请重新派单。

查看历史答复可核对当时的改动。同步后若手动把本机文件退回旧版，请在收回前检查冲突。继承不会自动重新应用已撤销的同版成果，尚未核验的同步文件也会继续暂缓写回。

## 断流后持续重试

在工作台的「自动重试」选「持续重试 · 每轮 5 次」，或派单时加 `--retry continuous`。已有任务可用 `node relay.mjs retry-mode 任务编号 continuous`。当网络断开、站点繁忙或临时限流时，交互请求会继续等待和重试，直至成功或手动停止。用 `node relay.mjs stop-retry 任务编号` 只停止当前重试，保留终端与在途回复。每次请求都可能计费。未选择时沿用站点的原设置。

## 直接运行项目里的工具

新建自动执行项目默认启用工作区 CLI。适配 Linux 的工具放入授权副本即可直接运行。已有项目沿用原权限。需要子代理、公开检索、白名单下载、GPU 和持久开发时，选择「All Allow · 副本内全开」，或由可信主端在首次调用时传 `preset:"all_allow"`。安装依赖和启用硬件的条件见[算力与权限](release/COMPUTE.md)、[工具镜像](release/IMAGES.md)和[GPU 与渲染](release/RENDER.md)。

## 功能概览

- **边做边聊**　直接在终端下方补充要求，也可等本轮答复后再发。点「接管到本地 CLI」在系统窗口继续用同一会话。
- **原任务接续**　「同步工作区」加入新文件、刷新未改的副本并保留冲突。休眠、保存结束后可直接追问。遇到未确认的执行，核对保存的副本后继续，旧命令不会自动重放。

- **本地工作台（支持中英文切换）**：包含工作台、任务看板、调度队列、独立助手四个视图，内置离线 Markdown/代码渲染、会话归档与回收站管理。
- **副本筛选与脱敏**：自动读取各级 `.gitignore`、`.relayignore`、`.relayprivacy`，启动前显示精确文件数、体积和 SHA-256。项目副本支持标准、大工程（最多 10,000 文件 / 单文件 8 GiB / 合计 16 GiB）和自定义三档。
- **WSL2 内核级隔离**：在 WSL2 Ubuntu `amd64` 中通过 `systemd-run --user` + `bwrap` + Landlock + `seccomp` 运行所选镜像锁定的 Linux CLI，容器内看不到 `/mnt/c`、`/run/WSL`、`/run/docker.sock` 和宿主凭据。开启逐条命令确认后，`run` 不经 `/bin/bash`，按 `argv` 校验 `.rules` 并交由你点选放行。
- **Codex 原生命令** 在允许直接执行的交互任务里自动启用 `exec_command` 和 `write_stdin`。读写副本可使用官方 `apply_patch` 引擎。工作台「本次工具」会显示当前可用项。
- **原生 WebSocket 终端与并发回收**：实时终端和历史快照跟随工作台主题。终端支持 `/`、`/skills`、`$`、`/model` 以及运行中调整预算和空闲休眠。已答复会话立即释放模型并发槽位，空闲终端默认 10 分钟休眠。
- **直连站点与本机网关**：支持 OpenAI Responses 接口的直连站点（密钥存 Windows DPAPI，支持多站备用切换）和本机回环网关（Ollama、LiteLLM、Bifrost、Magpie）。已登记的本机 Magpie 可随 Relay 自动拉起。
- **MCP 与受限客户端**：主端 `relay-workers-v2` 默认提供 12 个精简工具（设 `RELAY_MCP_PROFILE=full` 可展开 40 个）；另有 `relay-restricted` 给第三方客户端按单任务或固定副本受限接入。
- **技能与记忆**：支持在「独立助手 → 技能与 AGENTS.md」里单独编辑并导出明文 JSON 迁移包（不含密钥）；本地记忆用 AES-256-GCM 加密存入 SQLite。

<details>
<summary>更多界面截图（新建任务筛选 & 本机网关配置）</summary>

![新建任务副本忽略规则与核对启动区](docs/images/new-task-scope.png)

![本机回环网关（Magpie）站点登记表单](docs/images/local-gateway-setup.png)

</details>

## 环境要求

发行包已内置前端和运行依赖，无需 `npm install`。

- **仅看界面 / 起草任务**：Windows + PowerShell 7（`pwsh.exe`）+ Node.js ≥ 24
- **跑真实沙箱任务**：在上述基础上需要 WSL2 Ubuntu `amd64`（含 `systemd`、`bwrap`、`libseccomp2`、Python ≥ 3.11、内核支持 Landlock ABI 3+）
- **主端 MCP 派单（可选）**：Codex CLI 或其他支持 MCP 的客户端（如 Antigravity）

## 快速开始

### 1. 下载并启动工作台

将可信来源的 `Relay-Workers-2.5.0.zip` 解压到新目录，保留 `.agents` 等隐藏目录。仅看工作台时双击「启动本目录新版.cmd」。已准备好 Codex CLI 与 Ubuntu WSL2 时，首次使用双击「一键安装.cmd」。已安装 2.4.x 或 2.3.1 时，保存任务并正常退出后台和相关 Codex 窗口，双击「一键升级.cmd」。需要切回时用同一目录的「一键回退.cmd」。

<details>
<summary>可选：解压后校验 SHA256SUMS / 解除下载标记 / 本地目录启动</summary>

```powershell
# 核对随包校验和
Get-Content -LiteralPath .\SHA256SUMS | ForEach-Object {
    $hash, $file = $_ -split '  ', 2
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash -ne $hash) { throw "文件不一致 $file" }
}
# 若需手动在 PowerShell 中调用 .ps1，先解除浏览器下载标记
Get-ChildItem -Recurse -File | Unblock-File
# 本机已有旧插件缓存时，强制从当前解压目录启动
.\Open-Workbench.ps1 -Local
```

</details>

### 2. 配置站点或本机网关

打开工作台右上角「设置 → 站点与限额 → 登记新站点」：

- **直连 HTTPS 站点**：填地址和默认模型，复制界面生成的 `SetKey` 命令在 PowerShell 7 中运行，密钥仅在本机安全提示框录入并由 DPAPI 加密。
- **本机回环网关（如 Magpie / Ollama / LiteLLM）**：接入类型选「本机回环网关」，填 `http://127.0.0.1:<port>/v1`（Magpie 有一键填充），无密钥时选本地占位 Bearer，勾选确认后保存即可。详见 [本机回环网关接入](release/LOCAL-GATEWAY.md)。

### 3. 初始化 WSL2 沙箱与主端 MCP（按需）

一键安装成功后直接跳到第 4 步。如需单独准备沙箱，在解压目录的 PowerShell 7 中运行以下命令。

```powershell
# 若目标 Ubuntu 不是默认 WSL 发行版，先取消注释指定名称
# $env:RELAY_WSL_DISTRO = 'Ubuntu-24.04'
.\manage.ps1 -Action SetupSandbox -Groups base
.\manage.ps1 -Action Configure
```

需要接入本地 Codex CLI 的 MCP 派单时，再运行：

```powershell
.\manage.ps1 -Action Install
.\manage.ps1 -Action Check
```

安装后重启客户端即可看到 `relay-workers-v2`。升级旧版可参考 [升级与回退](release/MIGRATION.md)。

### 4. 开始第一条任务

主 Agent 可在授权范围内自行分工、派单和续聊。指定文件时，首次导入会记住清单，复用时可按任务进一步缩小范围。新工作区默认关闭公开搜索，已脱敏项目可在「项目设置」允许搜索。已有任务在「本次工具」单独开启。

从 2.3.1 起，已筛选的项目可在「导入工作区」或「项目设置」点「信任并一键导入」。以后自动带入范围内的 `AGENTS.md`、`MEMORY.md`、规则和技能。取消「完全信任此工作区」可恢复手选。

在首页点击「导入工作区」，选好目录、助手、站点和权限预设后即可启动；单次临时任务也可以在右上角「新建任务」直接拖入文件夹。跑完后在「变更与测试」查看 `changes.patch` 和命令回执。

## 使用前要知道的边界

- **数据去向**：只要你点了启动，被你放行的那份副本和对话内容依然会发往你选的模型接口，对方服务商可能会记录日志。不要把私钥、登录态或未脱敏的敏感文件放进任务副本。
- **成果和费用**　改动默认保存在任务库，启用自动合并后可写回无冲突文件。费用依据站点回执显示，重试、取消和断流也可能计费。
- **仅支持 Windows + WSL2**：暂不包含原生 macOS 或 Linux 宿主后端。

## 本机数据位置

| 数据 | 默认路径 | 说明 |
|---|---|---|
| 任务库、副本与加密记忆 | 新装优先 `D:\CodexWorkersV2`，回退 `%LOCALAPPDATA%\CodexWorkersV2` | 已有老目录不动；可在「设置 → 保存位置与 WSL」迁移 |
| 站点密钥库 | `%LOCALAPPDATA%\CodexWorkerVaultV2` | Windows DPAPI 按当前用户加密，不随任务目录迁移 |
| 旧版 1.1.0 数据 | `%LOCALAPPDATA%\CodexWorkers` | 与 2.x 完全隔离 |

## 详细文档

- [使用手册](release/docs/使用手册.md) · [功能说明](release/docs/功能说明.md) · [发版说明](RELEASE-NOTES.md)
- [沙箱与隔离机制](release/SANDBOX.md) · [本机回环网关与 Magpie](release/LOCAL-GATEWAY.md) · [调度与并发](release/SCHEDULING.md)
- [本地记忆](release/MEMORY.md) · [扩展与规则](release/EXTENSIONS.md) · [故障排查](release/TROUBLESHOOTING.md)
- [受限客户端](release/clients/README.md) · [架构说明](release/ARCHITECTURE.md) · [模块维护](release/MAINTENANCE.md) · [升级与回退](release/MIGRATION.md)

---

本项目认可并支持 [LINUX DO 社区](https://linux.do)，欢迎交流反馈。
