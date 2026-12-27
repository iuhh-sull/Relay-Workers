# Relay Workers

**中文** | [English](README.en.md)

给 Windows + WSL2 用的 AI 助手隔离工作台、命令行工具和 MCP 调度层。

平时混用开源模型、本地网关或第三方 API 写代码时，单靠提示词拦不住 Agent 满仓库 grep、误读 `.env` 或改到范围外的文件。Relay Workers 的做法很直白：**原仓库留在 Windows 本机，只把筛选脱敏后的独立副本放进 WSL2 容器里给助手干活**。改动默认留在任务库，你看过 `changes.patch` 和回执再决定要不要合。开启项目自动合并后，Relay 只写回无冲突的改动。授权和备份有效时，可以按批逆序撤销。

![工作台主界面](docs/images/workbench-main.png)

## 解决什么问题

- **物理裁剪上下文**：只交出你圈定的目录或文件清单。小模型和开源模型少了无关代码干扰，反而更守规矩。
- **不直接动原仓库**：读写和跑测试都在隔离副本里发生。成果默认留在审查区；开启自动合并后只写回无冲突改动，写回不满意可以按批逆序撤销，而且不会覆盖你后来在本地手工做的修改。
- **按项目省心复用**：首次导入定好目录、助手、站点和权限档位，后面同项目直接选了就能跑。敏感行在交付前会停在本机工作台让你逐项核对，不静默放行。
- **主端和子助手分工**：可以挂到 Codex CLI / Antigravity 这类主端通过 MCP 或 `relay.mjs` 派单，主力模型看架构和审查，把单测、重构、文档或第二意见交给便宜模型或本地网关并行跑。

## 核心能力

- **本地工作台（中英文切换）**：包含工作台、任务看板、调度队列（含依赖拓扑视图）、独立助手视图，内置离线 Markdown/代码渲染、会话归档回收站、导入目录树、实时变更预览、文本冲突三方/逐块合并，以及本机环境诊断（Doctor）与磁盘占用 Dry-Run 安全清理。
- **副本筛选、同步与继承**：自动读取各级 `.gitignore`、`.relayignore`、`.relayprivacy`（含凭据正则与高危赋值香农熵检测），启动前给出精确文件数、体积和 SHA-256，支持标准和大工程（最多 10,000 文件 / 单文件 8 GiB / 合计 16 GiB）档位。原任务支持「同步工作区」补入新文件并刷新助手未改过的文件（冲突保留副本、不传播删除）；也可以用 `inherit_from` 从现有任务进度分出新任务，沿用原范围与只读限制。
- **WSL2 内核级隔离与工具镜像**：在 WSL2 Ubuntu `amd64` 中通过 `systemd-run --user` + `bwrap` + Landlock + `seccomp` 运行所选镜像锁定的 Linux CLI，容器内看不到 `/mnt/c`、`/run/WSL`、`/run/docker.sock` 和宿主凭据。开启逐条命令审批时，`run` 不经 `/bin/bash`，按 `argv` 校验 `.rules` 后交由你放行。
- **四档场景化预设**：提供「只读审查」「标准开发」「高自主开发」和「All Allow · 副本内全开」（主端可传 `preset:"all_allow"`），按需开启工作区 CLI、白名单依赖源、公开搜索、原生子代理协作、GPU/Cycles 渲染与持久开发。详见 [算力与权限](release/COMPUTE.md)、[工具镜像](release/IMAGES.md) 与 [GPU 与渲染](release/RENDER.md)。
- **原生终端与边做边聊**：同源 WebSocket 实时终端，跟随工作台主题，支持 `/`、`/skills`、`$`、`/model`、终端下方实时补充要求，以及「接管到本地 CLI」切到系统终端窗口。允许直接执行的交互任务自动启用 Codex 原生 `exec_command` / `write_stdin` 与官方 `apply_patch`。已答复会话立即释放模型并发槽位，空闲终端默认 10 分钟休眠。
- **MCP 与命令行双入口**：主端 `relay-workers-v2` 默认提供 12 个带标准 `ToolAnnotations` 的精简工具（含 `worker_run`、`worker_continue`、`worker_collect`、`relay://job/{job_id}/result` 与 `/patch` 只读资源模板，设 `RELAY_MCP_PROFILE=full` 展开 40 个），另有 `relay-restricted` 给第三方客户端受限接入。不想开浏览器时，也可直接在解压目录用 `relay.cmd` / `node relay.mjs` 派单、等待、追问、回收以及运行 `disk` / `prune` / `doctor`（全部输出 JSON）。
- **直连站点、本机网关、持续重试与交互零硬截断**：支持 OpenAI Responses 接口直连站点（密钥存 Windows DPAPI，支持多站备用切换）和本机回环网关（Ollama、LiteLLM、Bifrost、Magpie；已登记的本机 Magpie 可随 Relay 自动拉起）。中转站断流或 503 时可开启「持续重试 · 每轮 5 次」（`--retry continuous`），随时用 `stop-retry` 停下而不中断终端。大工程交互任务 Token 提醒上限支持至 10 亿并展示非缓存 Token 与缓存命中率，**交互任务不做 Token 硬截断**（SDK 后台任务仍按预算止损）；遇到重复失败、乒乓或无进展空转时，可由语义卡死检测自动软暂停并保留现场供插话恢复。
- **可迁移技能与加密记忆**：在「独立助手 → 技能与 AGENTS.md」单独编辑并导出明文 JSON 迁移包（不含密钥）；本地记忆用 AES-256-GCM 加密存入 SQLite。

<details>
<summary>更多界面截图（新建任务筛选 & 本机网关配置）</summary>

![新建任务副本忽略规则与核对启动区](docs/images/new-task-scope.png)

![本机回环网关（Magpie）站点登记表单](docs/images/local-gateway-setup.png)

</details>

## 环境要求

发行包已内置前端和运行依赖，不需要 `npm install`。

- **仅看界面 / 起草任务**：Windows + PowerShell 7（`pwsh.exe`）+ Node.js ≥ 24
- **跑真实沙箱任务**：在上述基础上需要 WSL2 Ubuntu `amd64`（含 `systemd`、`bwrap`、`libseccomp2`、Python ≥ 3.11、内核支持 Landlock ABI 3+）
- **主端 MCP 派单（可选）**：Codex CLI 或其他支持 MCP 的客户端（如 Antigravity）

## 快速开始

### 1. 下载与安装

下载 [Relay-Workers-2.7.0.zip](https://github.com/iuhh-sull/Relay-Workers/releases/download/v2.7.0/Relay-Workers-2.7.0.zip) 和 [SHA256SUMS](https://github.com/iuhh-sull/Relay-Workers/releases/download/v2.7.0/SHA256SUMS)。核对摘要后完整解压到空目录，保留 `.agents` 等隐藏目录。安装包和升级说明见 [v2.7.0 发布页](https://github.com/iuhh-sull/Relay-Workers/releases/tag/v2.7.0)。

- **只想先看界面**：双击 `启动本目录新版.cmd`
- **首次完整安装**（已装好 Codex CLI 和 Ubuntu WSL2）：双击 `一键安装.cmd`，脚本会核对基础镜像、注册插件并打开工作台
- **从 2.6.0 / 2.5.0 / 2.4.x / 2.3.1 升级**：先保存任务、退出旧工作台后台和相关 Codex 窗口，双击 `一键升级.cmd`；需要回退时用同目录的 `一键回退.cmd`（详见 [升级与回退](release/MIGRATION.md)）

<details>
<summary>可选：校验 SHA256SUMS / 手动初始化沙箱与 MCP</summary>

```powershell
# 核对随包校验和
Get-Content -LiteralPath .\SHA256SUMS | ForEach-Object {
    $hash, $file = $_ -split '  ', 2
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash -ne $hash) { throw "文件不一致 $file" }
}
# 若需手动在 PowerShell 中调用 .ps1，先解除浏览器下载标记
Get-ChildItem -Recurse -File | Unblock-File

# 手动准备 WSL2 沙箱与 Codex 插件（一键安装已包含这一步）
# $env:RELAY_WSL_DISTRO = 'Ubuntu-24.04'
.\manage.ps1 -Action SetupSandbox -Groups base
.\manage.ps1 -Action Configure
# 同步 Antigravity 技能文件（只同步 skills/relay-workers，不触碰 mcp_config.json）
.\manage.ps1 -Action Install -SyncAntigravity
.\manage.ps1 -Action Check
```

</details>

### 2. 配置站点或本机网关

打开工作台右上角「设置 → 站点与限额 → 登记新站点」：

- **直连 HTTPS 站点**：填地址和默认模型，复制界面生成的 `SetKey` 命令在 PowerShell 7 运行，密钥只在安全提示框录入并由 DPAPI 加密。
- **本机回环网关（Magpie / Ollama / LiteLLM）**：接入类型选「本机回环网关」，填 `http://127.0.0.1:<port>/v1`（Magpie 有一键填充），无密钥选本地占位 Bearer，确认后保存。详见 [本机回环网关接入](release/LOCAL-GATEWAY.md)。

### 3. 开始派单

- **在工作台里用**：首页点「导入工作区」，选好目录、助手、站点和权限预设即可启动；已筛好的项目可勾选「信任并一键导入」自动带入项目说明、记忆和技能。
- **让主 Agent 派单**：直接把目录和目标告诉已接入 MCP 的主 Agent（它会调用 `worker_run` / `worker_continue` / `worker_collect`）。
- **从命令行跑**：

```powershell
$job = .\relay.cmd run "检查导出脚本并运行测试" --bundle demo | ConvertFrom-Json
.\relay.cmd wait $job.job_id
.\relay.cmd ask $job.job_id "修复第一个失败用例"
.\relay.cmd collect $job.job_id

# 环境自检、磁盘统计与安全清理（默认 Dry-Run，不删活跃/归档/被依赖任务）
.\relay.cmd doctor
.\relay.cmd disk
.\relay.cmd prune
```

更多命令行用法与持续重试参数见 [主端命令行](release/README.md#主端命令行)。

## 使用前要知道的边界

- **断网沙箱挡不住站方记录你发出去的内容**：只要任务启动，被你放行的副本和对话就会发往所选模型接口，对方可能留存日志。私钥、登录态和未脱敏文件不要放进副本。
- **成果与计费**：改动默认留在任务库，开启自动合并后只写回无冲突文件并支持按批撤销。费用按站点回执统计，重试、取消或断流请求同样可能被站方计费。
- **仅支持 Windows + WSL2**：暂不包含原生 macOS 或 Linux 宿主后端。

## 本机数据位置

| 数据 | 默认路径 | 说明 |
|---|---|---|
| 任务库、副本与加密记忆 | 新装优先 `D:\CodexWorkersV2`，回退 `%LOCALAPPDATA%\CodexWorkersV2` | 已有老目录不动；可在「设置 → 保存位置与 WSL」迁移 |
| 站点密钥库 | `%LOCALAPPDATA%\CodexWorkerVaultV2` | Windows DPAPI 按当前用户加密，不随任务目录迁移 |
| 旧版 1.1.0 数据 | `%LOCALAPPDATA%\CodexWorkers` | 与 2.x 完全隔离 |

## 详细文档

- [使用手册](release/docs/使用手册.md) · [功能说明](release/docs/功能说明.md) · [发版说明](RELEASE-NOTES.md) · [包内快速指南](release/README.md)
- [沙箱与隔离机制](release/SANDBOX.md) · [算力与权限](release/COMPUTE.md) · [工具镜像](release/IMAGES.md) · [GPU 与渲染](release/RENDER.md)
- [本机回环网关与 Magpie](release/LOCAL-GATEWAY.md) · [调度与并发](release/SCHEDULING.md) · [本地记忆](release/MEMORY.md) · [扩展与规则](release/EXTENSIONS.md)
- [故障排查](release/TROUBLESHOOTING.md) · [受限客户端](release/clients/README.md) · [架构说明](release/ARCHITECTURE.md) · [模块维护](release/MAINTENANCE.md) · [升级与回退](release/MIGRATION.md)

---

本项目认可并支持 [LINUX DO 社区](https://linux.do)，欢迎交流反馈。
