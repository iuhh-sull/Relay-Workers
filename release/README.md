# Relay Workers 2.5.0

这是 2.5.0 本地候选。核对命中行、撤销写回或处理同步中断时，请打开本机工作台。升级和回退前请先阅读[迁移说明](MIGRATION.md)。

把项目目录和目标告诉主 Agent。Relay 会筛选文件，在独立副本里分工、修改和测试，保留原项目。成果默认留在任务库，只有事先选择「自动合并到本机项目」才会按授权写回无冲突的文件。

追问会继续使用原副本。用 `inherit_from` 分出新任务时，来源的只读限制和文件范围仍然生效。敏感行需在新任务中核对。已撤销的同版成果和未核验的同步文件不会自动写回。要从本机当前版本开始，请用项目名称重新派单。

Follow-ups use the existing copy. A new job started with `inherit_from` keeps the source job’s read-only restrictions and file scope. Review flagged lines again for the new job. Undone versions and files awaiting sync confirmation stay out of automatic merges. To start from the current local files, submit a new job using the workspace name.

## 最快开始

| 你的情况 | 下一步 |
|---|---|
| 已装 2.4.x 或 2.3.1 | 保存任务，正常退出旧工作台后台和使用插件的 Codex。解压到新目录，双击 [一键升级.cmd](windows/一键升级.cmd)，完成后重新打开 Codex。如需恢复，用 [一键回退.cmd](windows/一键回退.cmd)。[查看备份与限制](MIGRATION.md) |
| 已有站点和沙箱 | 告诉主 Agent「在 D:/Projects/demo 里检查导出脚本，运行测试，列出改动」。也可直接在首页写任务，点「导入工作区」，选目录和权限后开始 |
| 首次安装 | 准备好下表中的 Node.js、PowerShell、Codex CLI 和 Ubuntu WSL2 后，解压到新目录，双击 [一键安装.cmd](windows/一键安装.cmd)。脚本检查基础镜像，缺少时下载并验证，注册主端插件后打开工作台。首次登记站点，请用「设置 → 站点与限额」。重新打开 Codex 即可派单 |
| 先看界面 | 有 Node.js 24+ 和 PowerShell 7 即可双击 **启动本目录新版.cmd**，暂不安装插件和镜像 |

**权限怎么选**　只看代码选「只读审查」，需要改代码、跑测试选「标准开发」，希望助手自己分工选「高自主开发」。需要 GPU、依赖下载和持久开发时，选「All Allow · 副本内全开」。后两项会在助手权限允许时开启公开搜索。搜索词会发给模型站点，软件源会收到下载路径。只把适合这些服务的材料放进副本。

**交给 Agent**　可信主端用 `worker_run` 导入并派单，`worker_continue` 追加要求，`worker_collect` 取回答复和变更清单。首次直接指定目录会保存工作区授权，默认带入筛选范围内的项目说明，采用大工程容量并自动开始，可能产生模型费用。想先预览文件，可让主端用 `worker_spawn(op="project")` 生成草稿。参见[派单示例](ARCHITECTURE.md)。

**直接用已有工具**　新建允许自动执行命令的工作区默认开启工作区 CLI，可在副本里运行兼容 Linux 的程序。默认不开启软件源、搜索、GPU 或子代理。选择预设可一次开启需要的功能。原有工作区保留已保存的授权。

**配置一次即可**　在工作区展开「子代理、算力与工具镜像」，可更换[工具镜像](IMAGES.md)、调整[并发和资源](COMPUTE.md)，或分开设置[命令行 GPU 与 Blender 渲染](RENDER.md)。任务首次启动会锁定镜像修订版。主端已有工作区只需引用项目名。

## 主端命令行

已配置站点和隔离环境时，主 Agent 可直接使用 MCP，也可以在解压目录运行以下命令。两种入口共用任务和授权，后台自动启动，无需打开浏览器。已有工作区用 `--bundle demo` 代替 `--folder` 和路径。

```powershell
$job = node .\relay.mjs run "检查导出脚本并运行测试" --folder "D:/Projects/demo" | ConvertFrom-Json
$id = $job.job_id
node .\relay.mjs wait $id
node .\relay.mjs ask $id "在原副本中修复第一个失败用例"
node .\relay.mjs wait $id
node .\relay.mjs collect $id
```

- 运行 `node relay.mjs list` 查看工作区和站点。多站点时按已授权的范围添加 `--provider 站点编号`。命令退出或等待超时后，任务仍由本机后台管理。收到 `queued` 或 `claimed` 时，先查送达状态，避免重复派单。
- `wait` 默认等 55 秒。答复预览最多 240 字。用 `node relay.mjs result $id --reply 1 --offset 240 --limit 600` 按需续读，请将示例中的 1 和 240 替换为回执 `answer_page.reply` 和 `answer_page.next_offset`。只有部分内容时查看 `partial_preview`，可用 `result` 加 `--source partial` 分段读取。只关心进展可用 `events` 和 `--after-event`，事件里不附正文。
- `collect` 默认查看变更。显式加 `--apply` 才请求按项目设置回收。所有命令输出 JSON。运行 `node relay.mjs help` 查看用法。在已安装插件目录也可用 `node server.mjs cli` 加同样的命令。
- 上游工具片段冲突时优先使用完整终帧，差异仅作诊断。读不到工作区外的文件时，错误会反馈给原会话，可以直接继续追问。

### 持续重试

告诉主 Agent「这个任务断流后一直重试，每轮 5 次」即可。主端用 `worker_run({bundle:"demo",task:"运行测试",retry_mode:"continuous"})`，或在上面的 run 命令加 `--retry continuous`。也可在站点、新建任务或「本次设置」里选择「自动重试 → 持续重试 · 每轮 5 次」。

| 要做什么 | 已有任务的命令 |
|---|---|
| 持续重试 | `node relay.mjs retry-mode $id continuous` |
| 查看轮次和倒计时 | `node relay.mjs status $id` |
| 只停当前重试，保留终端 | `node relay.mjs stop-retry $id` |
| 改为最多重试 3 次 | `node relay.mjs retry-mode $id limited --retry-limit 3` |
| 关闭后续自动重试 | `node relay.mjs retry-mode $id off` |

首发单独计数。每轮 5 次仍遇到断流、503 等临时故障时，会按退避和站点等待要求再开一轮。每次尝试都可能计费。已发送的回复继续接收。模式变更从下一次模型请求生效。身份验证失败、明确额度耗尽、站点禁止重试时保留原因，等待处理。详见[故障处理](TROUBLESHOOTING.md#自动重试与手动恢复)。

**继续和恢复**　工作台使用协议 44。兼容的旧终端会先完成当前答复、保存并核对副本，再由新版按原任务编号继续。遇到未核实的投递或执行，先查看回执。原终端中的未保存状态无法随进程迁移。

## 常用入口

| 你想做什么 | 在哪里操作 |
|---|---|
| 试用本次解压的版本 | 双击解压目录里的 `启动本目录新版.cmd`。保留旧目录，打开原任务发送消息。已安装的主端 MCP 请按[升级与回退](MIGRATION.md)更新 |
| 第一次用 | [准备 Windows 和沙箱](docs/使用手册.md)，双击 [打开子代理工作台.cmd](windows/打开子代理工作台.cmd)，在「设置 → 站点与限额」登记模型站点 |
| 已有助手和站点 | 首页「开始工作」写下任务 →「导入工作区」→ 选择文件夹或粘贴路径 →「导入并开始」 |
| 已经筛好项目文件 | 「导入工作区」或「项目设置」→「信任并一键导入」。以后自动带入项目说明、记忆、规则和技能 |
| 接着处理主端的草稿 | 打开原任务 →「核对并导入工作区」或「导入或复用工作区」。只想上传一次可用「选择或拖入本地目录」 |
| 让 Agent 自动派单和追问 | 「项目设置」选「自动开始」或「运行命令前问我」。主端会按任务选择授权范围内的工具和文件 |
| 只让助手处理指定文件 | 直接告诉主 Agent 文件名。首次直接导入时限定清单，后续只复用这些路径。需要先核对时让主端建草稿。可在「项目设置 → 项目名称与忽略规则」修改 |
| 查询 Blender、Three.js 等公开文档 | 仅对已脱敏或非敏感副本，在「项目设置」勾选「允许公开搜索」。已有任务在「本次工具」开启，已发出的检索词无法撤回 |
| 更换项目、调整权限或取消授权 | 首页「管理工作区」→「项目设置」或「撤销授权」 |
| 改完设置后继续原任务 | 看到工作区授权变化的提醒时，可直接启动原草稿或在原会话发送消息，沿用已保存的隔离副本 |
| 迁移助手说明和技能 | 「独立助手」→「技能与 AGENTS.md」→「导出已勾选内容」。在目标助手点「导入说明或迁移包」，选择站点再保存 |
| 让 Codex 改文件、运行测试 | 选「修改并测试」并允许直接执行。交互任务会自动开启 `exec_command` 和 `write_stdin`。在「本次工具」查看原生命令与 `apply_patch` 状态 |
| 临时调整要求 | 在终端下方直接输入，按 Enter 立即补充。想等助手做完这一轮，点「答复后发送」。只存草稿用「仅排队」 |
| 让助手连续处理多步操作 | 工作区选「副本内执行」和「自动开始」。支持原生命令时，助手可以根据上一步结果直接进行下一步本地操作 |
| 看助手用了什么工具 | 在「终端」或「对话」点开「读取 ×2 · 写入 · 执行命令」一类的摘要，查看工具名、文件路径或命令摘要和执行状态 |
| 刚在电脑上添加新文件 | 原任务 →「同步工作区」。仅添加新文件，保留同名内容，不会写回电脑上的原目录 |
| 恢复之前的工作 | 休眠或保存结束后，在原任务输入下一句话按 Enter。若限额用完，先点「调整限额」 |
| 执行回执丢失 | 点「核对后继续」，确认恢复来源和文件。助手按已保存进度接续，旧命令不会自动重放 |
| 使用原生 Codex | 点「接管到本地 CLI」打开同一会话的系统终端，或选「页内接管」。输入 `/`、`/skills` 或 `$`，改模型到「任务设置 → 本次设置」 |
| 找到当前数据目录 | 「设置 → 保存位置与 WSL」。新安装优先使用可用的 `D:\CodexWorkersV2`，已有任务库保持原位置 |

**什么时候问我** 可选「自动开始」「运行命令前问我」「每次开始前问我」。首次直接导入默认选「修改并测试」和「自动开始」，以助手权限为限。自动开始后，这位助手在授权范围内可重复读取筛选后的最新项目文件并发起付费请求。若只想保存项目，留空任务要求再点「保存工作区」。

**选择可发给站点的内容。** 任务正文、已选说明、文件内容和工具结果可能发给所选模型站点，网关也可能转发给上游。不要加入密钥、登录态或未经许可的材料。关闭软件下载和搜索后，模型请求仍会发出。重试、取消或中断的请求也可能计费。Relay 不掌握站点余额。

## 前置条件

工作台前端与运行依赖已随包打包，不需要单独执行 `npm install`。

| 使用方式 | Windows 本机要求 | 额外环境要求 |
|---|---|---|
| 仅查看工作台与起草任务 | Windows、PowerShell 7（`pwsh.exe`）、Node.js ≥ 24 | 无需安装插件、WSL 或模型账号，不发送推理请求 |
| 连接本机回环网关（查看或准备） | 上述本机要求 | 支持 OpenAI Responses 流式接口（`POST /v1/responses`）的网关。已配置的本机 Magpie 可随 Relay 启动 |
| 运行真实交互任务与隔离沙箱 | 上述本机要求 | WSL2 Ubuntu `amd64`（普通 Linux 用户、`systemd` 用户服务、`bwrap`、`systemd-run`、`apt-get`、`dpkg-deb`、`flock`、`libseccomp2`、Python ≥ 3.11、内核支持 Landlock ABI 3，回环测试和任务内依赖下载需 ABI 4+），以及本机 DPAPI 密钥或本机回环网关 |
| 接入主端 MCP 编排（可选） | 上述全部要求 | 支持本地插件与 MCP 的 Codex CLI（`codex.exe` 或 `codex.cmd`） |

## 快速上手

### 1. 解压并校验安装包

把手中的完整包解压到新空目录，保留 `.agents` 等隐藏目录，不要覆盖旧版。在解压根目录打开 PowerShell 7，核对随包 `SHA256SUMS` 和脚本语法。校验文件只能帮助检查完整性，请另行确认来源可信。

```powershell
Get-Content -LiteralPath .\SHA256SUMS | ForEach-Object {
    $hash, $file = $_ -split '  ', 2
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash -ne $hash) { throw "文件不一致 $file" }
}
node.exe --check .\plugins\relay-workers\server.mjs
node.exe --check .\plugins\relay-workers\client.mjs
```

### 2. 启动工作台

双击解压根目录的 [打开子代理工作台.cmd](windows/打开子代理工作台.cmd)。启动器优先用 PowerShell 7，找不到时会尝试系统自带的 Windows PowerShell，沿用本机脚本执行策略。管理命令请用 PowerShell 7。仅查看工作台和起草任务可先跳过插件和 WSL。工作台地址只供本机使用。

启动器优先打开已安装的 2.5.0、2.4.2、2.4.1、2.4.x 或 2.3.1 缓存。想直接从这次新解压的目录启动，可运行带 `-Local` 参数的启动器，核对控制台输出的版本和入口路径。

```powershell
.\Open-Workbench.ps1 -Local
```

已安装过早期 Demo 或试用版的用户，升级前请先按 [升级与回退](MIGRATION.md) 注销旧插件再安装新版。

### 3. 登记模型站点或本机回环网关

通用包不预置模型站点，已有本机配置会继续生效。首次使用请进入右上角「设置 → 站点与限额 → 登记新站点」：

- **公开 HTTPS 站点**：填入自定站点编号（后文示例中的 `my-provider` 和 `your-model-id` 均为占位符）、兼容 OpenAI Responses 流式接口的基础地址和默认模型。展开「在本机设置凭据」，复制界面生成的绝对路径命令到 PowerShell 7 运行（解压包调用 `manage.ps1`，缓存插件直接调用同目录的 `vault.ps1`），只在安全提示框里输入密钥。
- **本机回环网关（以 Magpie 为例）**：将「接入类型」切为「本机回环网关」，点击「填入 Magpie 默认地址」（`http://127.0.0.1:3425/v1`）或输入实际监听地址。选择预设会勾选「随 Relay 启动 Magpie」。保存后立即检查，下次打开工作台或 MCP 时也会检查，端口已有监听时跳过启动。无 Gateway Key 时用「本地占位 Bearer」，开启认证时选「使用本机 DPAPI 密钥」并运行 `SetKey` 录入。核对后勾选「我确认该地址为本机回环服务」并保存，详见 [本机回环网关接入](LOCAL-GATEWAY.md)。

「已配置」只表示本机存在凭据文件，「测试目录连通」会请求站点的模型目录，不能证明模型对话和工具调用一定成功。若站点不提供模型目录，可勾选「站点没有模型目录」直接使用确认的模型。

### 4. 配置 WSL2 沙箱与可选主端 MCP

交互任务需要隔离镜像。如果默认 WSL 发行版不是目标 Ubuntu `amd64`，先在「设置 → 保存位置与 WSL」选好发行版，或在当前 PowerShell 7 指定 `$env:RELAY_WSL_DISTRO`，再从同一个终端运行构建与启动命令：

```powershell
# 如需指定非默认发行版，先取消下面这行注释并替换为实际名称
# $env:RELAY_WSL_DISTRO = 'Ubuntu-24.04'
.\manage.ps1 -Action SetupSandbox -Groups base
.\manage.ps1 -Action Configure
.\Open-Workbench.ps1
```

基础组包含 Python、pip、venv、Node.js 和 npm。省略分组时安装扩展组。三维项目可让主 Agent 按需[准备 Blender 镜像](IMAGES.md)。需要让本地 Codex 主端通过 MCP 派单时，在普通用户权限的 PowerShell 7 执行安装与核对，然后重启 Codex 主端检查 `relay-workers-v2`：

```powershell
.\manage.ps1 -Action Install
.\manage.ps1 -Action Check
```

### 5. 导入一次，以后直接派单

首页点「导入工作区」，选目录、助手和站点。项目已筛选好时，直接点「信任并一键导入」。填了任务时，按钮会按确认方式显示「信任并开始任务」或「信任并导入，稍后核对」。工作区会记住选择，以后自动带入范围内的说明、项目记忆、规则和技能。

想自己挑选时，保持「完全信任此工作区」关闭，点「预览文件和项目说明」逐项选择。已有项目可在「项目设置」随时切换。详见[项目说明和技能](EXTENSIONS.md)。

**查看渲染图**　直接让助手看副本里的 PNG、JPEG、WebP 或 GIF。预览通过副本读取权限检查，去除元数据后发给所选模型。旧镜像缺少 Pillow 时，更新基础镜像或安装媒体组件。模型需支持图片输入。

**大文件或 3D 项目**　在「导入工作区」或首页「项目设置」将「副本容量」改成「大工程」，保存后每次派单自动沿用。标准档沿用 500 个文件、单个 32 MiB、总计 64 MiB。大工程档允许 10000 个文件、单个 8 GiB、总计 16 GiB。「自定义容量」最多可设置 20000 个文件、单个 16384 MiB、总计 65536 MiB。每个任务保存独立加密快照，请为任务库和 WSL 分别留出复制空间。变更回收仍限 500 个文件、单个 32 MiB、总计 64 MiB。

以后在首页选已有工作区即可复用。主端也可按[项目派单示例](ARCHITECTURE.md)引用工作区名称。若只需要一次性副本，用「新建任务 → 副本内执行」选择或拖入文件夹。浏览器一次上传最多 500 个文件、单文件 32 MiB、合计 64 MiB。超限时可跳过大文件，助手无法使用被跳过的素材。

答复后立即释放站点名额，历史和成果保留。要继续就发下一条消息。默认空闲 10 分钟后，符合条件的交互终端自动休眠。到「变更与测试」核对差异和测试结果后再决定是否合并。

## 本机数据

| 内容 | 本机默认位置 | 说明 |
|---|---|---|
| 任务库、副本、本地记忆与监测记录 | 首次优先 `D:\CodexWorkersV2`，不适用时回到 `%LOCALAPPDATA%\CodexWorkersV2` | 可在「设置 → 保存位置与 WSL」迁到独立空目录。WSL 虚拟磁盘另行管理 |
| 本机设置、客户端授权和存储位置记录 | `%LOCALAPPDATA%\CodexWorkersV2` | 随 Windows 用户保留 |
| Windows DPAPI 密钥库 | `%LOCALAPPDATA%\CodexWorkerVaultV2` | 由 Windows DPAPI 按当前用户加密保存（`.dpapi` 与 `.bak`），不随任务目录迁移 |
| 旧版 1.1.0 数据 | `%LOCALAPPDATA%\CodexWorkers` | 与 2.5.0 完全分开，互不覆盖 |

## 文档导航

- 入门与参考：[使用手册](docs/使用手册.md) · [功能说明](docs/功能说明.md)
- 沙箱、调度与排查：[沙箱与材料](SANDBOX.md) · [调度与用量](SCHEDULING.md) · [故障排查](TROUBLESHOOTING.md)
- 本机网关接入：[本机回环网关与 Magpie](LOCAL-GATEWAY.md) · [Magpie 轮次适配与开源许可](MAGPIE.md)
- 记忆、扩展与兼容：[本地记忆](MEMORY.md) · [扩展与规则](EXTENSIONS.md) · [配置兼容清单（106 项）](../src/config/COMPATIBILITY.md)
- 多端接入与运维：[受限客户端指南](clients/README.md) · [架构与接口](ARCHITECTURE.md) · [模块维护](MAINTENANCE.md) · [升级与回退](MIGRATION.md) · [第三方声明](https://github.com/iuhh-sull/Relay-Workers/releases/tag/v2.4.1)

## 已验证范围与限制

工作区、技能、终端与子代理的联调使用 Linux、Chromium、官方 CLI 和本机模拟站点。Blender 单帧 CPU 渲染用合成立方体验证，GPU 授权与回落流程用模拟设备验证。

Windows 真机部署、真实 WSL2 镜像构建与执行、RTX 5080 与驱动、Windows DPAPI 实际加解密、真实上游付费站点稳定性，以及真机 Magpie 和第三方客户端的在线会话，仍需在获授权的目标主机上实际核对。当前不包含原生 Linux 或 macOS 后端。
