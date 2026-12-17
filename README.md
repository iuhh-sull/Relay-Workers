# Relay Workers 2.0.4

**中文** | [English](README.en.md)

把筛选过的文本或独立副本交给外部助手，原项目留在你或可信主进程手里。助手只能在隔离工作区里读文件、写代码、跑测试或做公开检索，每一笔启动、扩权和回收都由你本人确认。

**先确认哪些材料可以离开本机。** 只要任务启动，获准内容就会发往所选模型站点，对方可能会留存任务正文、文件内容、命令结果和交互轨迹。哪怕隔离容器本身完全断网，模型请求依然会发出，所以不要放入私有密钥、登录态或未经筛选的目录。

## 它不做什么

正式版 2.0.4 有几条硬边界，先说在前面：

- 不会自动合代码。下载回来的副本和 `changes.patch` 只停在审查区，既不会写回原项目，也不会替你跑测试脚本。
- 不代管账单和余额。Relay 查不到真实账户余额，也无法保证 503、断流或中途取消的请求不被站方计费。
- 不静默扩权或切站。外部助手和 MCP 不能代你批权限、开搜索或换站点；直连多站切站只在你启动前明确勾选的候选范围内触发。
- 不启动也不托管第三方网关。接入 Magpie、LiteLLM、Ollama 等本机服务时，Relay 只连接你确认过的显式回环地址，不拉起进程、不改网关配置，也不扫描本机端口。
- 不再附带离线演练。正式安装包已移除早期 Demo 的演练入口，只保留工作台、主端 MCP 和受限客户端三种正式入口。

## 主要功能

### 4+1 工作台与离线排版

左侧分为「工作台」「任务看板」「调度队列」「独立助手」四个视图；会话内提供「对话」「变更与测试」「终端」「运行与恢复」四个工作区页签，配合右侧「任务设置」抽屉和「当前状态」面板。工作台支持中英文界面一键切换，并提供已结束会话的归档、移入回收站、恢复与永久删除管理。Markdown、表格、代码块和链接全部在本机排版，不加载外部图片。终端走同源 WebSocket 实时推流，断线即转为只读，不会重发未确认的按键。

### WSL2 隔离沙箱与逐条命令确认

交互任务在 WSL2 Ubuntu `amd64` 下运行固定版本的官方 Linux CLI `0.177.4`，由 `systemd-run --user`、`bwrap`、Landlock ABI 3+ 与 `libseccomp2` 隔离，容器内看不到 `/mnt/c`、`/run/WSL`、`/run/docker.sock` 或宿主凭据。支持 2 / 4 / 8 GiB 三档资源配置，也可按需打开沙箱内私有回环测试（需 Landlock ABI 4+）。开启逐条命令确认后，`run` 改收 `argv` 数组而不经过 `/bin/bash`，可以配合隔离镜像内的 `codex execpolicy check` 本地校验 `.rules`，未命中自动规则的命令经 `UNIX SEQPACKET` 通道等你点击放行。

### 主端 MCP 与受限客户端

主端 `relay-workers-v2` 默认只暴露 9 个工具（`worker_discover`、`worker_spawn`、`worker_wait`、`worker_inspect`、`worker_message`、`worker_control`、`worker_panel`、`worker_admin`、`worker_memory`），在启动环境里设 `RELAY_MCP_PROFILE=full` 并重启可切回 35 个独立工具。第三方客户端可通过 `relay-restricted` 绑定单个已有任务，或按 `--bundle` 与 `--copy read|write|exec` 绑定固定副本和单一站点模型，不能自行换材料、开搜索或切站。

### 本机回环网关与直连多站

支持接入本机已启动的 Magpie（默认 `http://127.0.0.1:3425/v1`）、LiteLLM、Bifrost、Ollama 等 OpenAI Responses 流式服务，区分「灵活路由」与「严格单站去向提醒」，可选本地占位 Bearer 或本机 DPAPI 密钥。勾选「上游为聚合网关」后默认最多补试 1 次，并按模型隔离 429、503 和流中断冷却。直连站点则可在工作台勾选 1 至 7 个备用站点开启自动切站（聚合网关与严格去向站点不参与）。

### 加密记忆、项目说明与目录迁移

任务、助手和项目记忆用 AES-256-GCM 密文与本机 HMAC 存在 SQLite 中，不落明文。项目说明扩展（单个 `.md` ≤ 32 KiB，单任务最多 16 项、合计 ≤ 64 KiB）经登记、启用、本人批准后带 HMAC-SHA-256 回执装配。任务库、副本与监测记录可在「设置 → 保存位置与 WSL」迁到新的空目录。

![工作台主界面与任务设置抽屉](docs/images/workbench-main.png)

![新建任务副本忽略规则与核对启动区](docs/images/new-task-scope.png)

![本机回环网关（Magpie）站点登记表单](docs/images/local-gateway-setup.png)

## 前置条件

工作台前端与运行依赖已随包打包，不需要单独执行 `npm install`。

| 使用方式 | Windows 本机要求 | 额外环境要求 |
|---|---|---|
| 仅查看工作台与起草任务 | Windows、PowerShell 7（`pwsh.exe`）、Node.js ≥ 24 | 无需安装插件、WSL 或模型账号，不发送推理请求 |
| 连接本机回环网关（查看或准备） | 上述本机要求 | 本机已启动支持 OpenAI Responses 流式接口（`POST /v1/responses`）的网关服务 |
| 运行真实交互任务与隔离沙箱 | 上述本机要求 | WSL2 Ubuntu `amd64`（普通 Linux 用户、`systemd` 用户服务、`bwrap`、`systemd-run`、`apt-get`、`dpkg-deb`、`flock`、`libseccomp2`、Python ≥ 3.11、内核支持 Landlock ABI 3，回环测试需 ABI 4+），以及本机 DPAPI 密钥或本机回环网关 |
| 接入主端 MCP 编排（可选） | 上述全部要求 | 支持本地插件与 MCP 的 Codex CLI（`codex.exe` 或 `codex.cmd`） |

## 快速上手

### 1. 解压并校验安装包

把 [Relay-Workers-2.0.4.zip](https://github.com/iuhh-sull/Relay-Workers/releases/download/v2.0.4/Relay-Workers-2.0.4.zip) 完整解压到一个新的空目录，保留 `.agents` 等隐藏目录，不要覆盖旧版 `1.1.0` 目录。在解压根目录打开 PowerShell 7 核对随包 [SHA256SUMS](https://github.com/iuhh-sull/Relay-Workers/releases/download/v2.0.4/SHA256SUMS) 与脚本语法（如从 Release 页面下载压缩包，可先对压缩包本身核对 [发版说明](RELEASE-NOTES.md) 中的 SHA-256）：

```powershell
Get-Content -LiteralPath .\SHA256SUMS | ForEach-Object {
    $hash, $file = $_ -split '  ', 2
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash -ne $hash) { throw "文件不一致 $file" }
}
node.exe --check .\plugins\relay-workers\server.mjs
node.exe --check .\plugins\relay-workers\client.mjs
```

### 2. 启动工作台

推荐直接双击 [打开子代理工作台.cmd](release/windows/打开子代理工作台.cmd) 启动工作台（`2.0.4` 起已内置 `-ExecutionPolicy Bypass`，避免浏览器下载解压后 PowerShell 拦截未签名脚本；首次双击若弹出 Windows SmartScreen，点击「更多信息 → 仍要运行」即可）。

如需在 PowerShell 7 中手动直接运行 [Open-Workbench.ps1](release/windows/Open-Workbench.ps1) 或 `manage.ps1`，核对完 `SHA256SUMS` 后先在解压根目录执行一次解除下载标记即可：

```powershell
Get-ChildItem -Recurse -File | Unblock-File
```

只看界面、建助手、登记站点和起草任务无需安装主端插件，本机工作台地址不要分享给他人。

如果本机此前安装过 2.0 插件，启动器会优先打开已安装的插件缓存。想直接从这次新解压的目录启动，先在原工作台保存任务并停止后台，再运行带 `-Local` 参数的启动器，核对控制台输出的版本和入口路径：

```powershell
.\Open-Workbench.ps1 -Local
```

已安装过早期 Demo 或试用版的用户，升级前请先按 [升级与回退](release/MIGRATION.md) 注销旧插件再安装新版。

### 3. 登记模型站点或本机回环网关

通用正式包不预置任何模型站点，已有本机配置会继续生效。首次使用请进入右上角「设置 → 站点与限额 → 登记新站点」：

- **公开 HTTPS 站点**：填入自定站点编号（后文示例中的 `my-provider` 和 `your-model-id` 均为占位符）、兼容 OpenAI Responses 流式接口的基础地址和默认模型。展开「在本机设置凭据」，复制界面生成的绝对路径命令到 PowerShell 7 运行（解压包调用 `manage.ps1`，缓存插件直接调用同目录的 `vault.ps1`），只在安全提示框里输入密钥。
- **本机回环网关（以 Magpie 为例）**：将「接入类型」切为「本机回环网关」，点击「填入 Magpie 默认地址」（`http://127.0.0.1:3425/v1`）或输入实际监听地址。无 Gateway Key 时用「本地占位 Bearer」，开启认证时选「使用本机 DPAPI 密钥」并运行 `SetKey` 录入。核对后勾选「我确认该地址为本机回环服务」并保存，详见 [本机回环网关接入](release/LOCAL-GATEWAY.md)。

「已配置」只表示本机存在凭据文件，「测试目录连通」会请求站点的模型目录，不能证明模型对话和工具调用一定成功。若站点不提供模型目录，可勾选「站点没有模型目录」直接使用确认的模型。

### 4. 配置 WSL2 沙箱与可选主端 MCP

交互任务需要隔离镜像。如果默认 WSL 发行版不是目标 Ubuntu `amd64`，先在当前 PowerShell 7 指定 `$env:RELAY_WSL_DISTRO`，再从同一个终端运行构建与启动命令：

```powershell
# 如需指定非默认发行版，先取消下面这行注释并替换为实际名称
# $env:RELAY_WSL_DISTRO = 'Ubuntu-24.04'
.\manage.ps1 -Action SetupSandbox -Groups base
.\manage.ps1 -Action Configure
.\Open-Workbench.ps1
```

这里用 `-Groups base` 加快初次准备（默认组为 `extended`），后续可通过主端 `worker_components` 按需增减。需要让本地 Codex 主端通过 MCP 派单时，在普通用户权限的 PowerShell 7 执行安装与核对，然后重启 Codex 主端检查 `relay-workers-v2`：

```powershell
.\manage.ps1 -Action Install
.\manage.ps1 -Action Check
```

### 5. 起草并启动第一条任务

在左侧「独立助手」建一个助手并设好默认模型与推理档位，接着点顶部「新建任务」。选择「只读副本」「读写副本」或「副本内执行」时，可以点「选择文件夹」或直接拖入目录。工作台会在浏览器本机自动读取各级 `.gitignore`、`.relayignore` 和 `.relayprivacy`，叠加导入或手写忽略规则后只提交保留的副本（最多 500 个文件、单文件 ≤ 32 MiB、合计 ≤ 64 MiB）。

点「创建并核对」（非排队任务也可勾选「在这里核对并启动」直接在表单内核对），检查「本次范围」中的文件字节、SHA-256 和外发预览后亲自确认启动。运行结束后在「运行与恢复 → 执行明细」和「变更与测试」审阅工具回执、退出码和差异补丁，再决定验收或追问。

## 数据与凭据路径

| 内容 | 本机默认位置 | 说明 |
|---|---|---|
| 任务库、副本、本地记忆与监测记录 | `%LOCALAPPDATA%\CodexWorkersV2` | 可通过「设置 → 保存位置与 WSL」将任务数据迁移到独立空目录，本机设置与客户端授权仍留在默认目录 |
| Windows DPAPI 密钥库 | `%LOCALAPPDATA%\CodexWorkerVaultV2` | 由 Windows DPAPI 按当前用户加密保存（`.dpapi` 与 `.bak`），不随任务目录迁移 |
| 旧版 1.1.0 数据 | `%LOCALAPPDATA%\CodexWorkers` | 与 2.0.4 完全分开，互不覆盖 |

## 文档导航

- 入门与参考：[使用手册](release/docs/使用手册.md) · [功能说明](release/docs/功能说明.md) · [发版说明](RELEASE-NOTES.md)
- 沙箱、调度与排查：[沙箱与材料](release/SANDBOX.md) · [调度与用量](release/SCHEDULING.md) · [故障排查](release/TROUBLESHOOTING.md)
- 本机网关接入：[本机回环网关与 Magpie](release/LOCAL-GATEWAY.md) · [Magpie 轮次适配与开源许可](release/MAGPIE.md)
- 记忆、扩展与兼容：[本地记忆](release/MEMORY.md) · [扩展与规则](release/EXTENSIONS.md) · [配置兼容清单（106 项）](src/config/COMPATIBILITY.md)
- 多端接入与运维：[受限客户端指南](release/clients/README.md) · [架构与接口](release/ARCHITECTURE.md) · [模块维护](release/MAINTENANCE.md) · [升级与回退](release/MIGRATION.md) · [第三方声明](https://github.com/iuhh-sull/Relay-Workers/releases/tag/v2.0.4)

## 已验证范围与限制

2.0.4 版在隔离环境中通过 3 项发行包检查和 20 项基础测试，跳过 1 项需要 Windows 与 WSL 实机的测试；离线工作台首页返回 HTTP 200。Windows 真机已完成解压部署（Node.js 24）、WSL2 沙箱就绪（Landlock ABI 7）、Antigravity `relay-workers-v2` MCP 接入，以及本机 Magpie 回环网关（`http://127.0.0.1:3425/v1`）端到端会话实测。

以下为 2.0.0 历史联测记录，本次未重跑完整套件。

- 离线与 Linux 模拟环境回归：`469/472` 通过（3 项因环境条件跳过）。
- 浏览器工作台与官方 Linux CLI `0.177.4` 联测：`22/22` 通过（配合真实伪终端与本机模拟响应，覆盖读写、Python 回读、运行中撤权、单任务重载与独立终端确认）。
- 正式包离线安装与回退：`6/6` 通过。

真实上游付费站点稳定性与第三方受限客户端在线会话仍需按各自目标环境核对。当前不包含原生 Linux 或 macOS 后端。

---

## 社区认可

本项目认可并支持 [LINUX DO 社区](https://linux.do)，欢迎交流与讨论。
