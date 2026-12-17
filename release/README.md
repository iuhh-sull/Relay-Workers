# Relay Workers 2.1.3

在首页写下任务，选一次项目。以后可以直接开始，也可以让主端 Agent 准备好项目、助手和权限，只在需要时向你确认。助手在隔离副本里修改和测试，原项目由你决定是否合并。

**工作台协议 33**　如需带入大工程素材与项目技能，可在「管理工作区 → 项目设置」选择「大工程」并勾选「带入项目技能」，检查忽略规则后重新预览并保存；新任务使用更新后的副本，已有任务保留原快照。

## 从这里开始

| 你想做什么 | 在哪里操作 |
|---|---|
| 试用本次解压的版本 | 保存旧任务并退出旧后台，双击解压目录里的 `启动本目录新版.cmd`。这只启动本目录的工作台，不替换已安装的主端插件 |
| 第一次用 | [准备 Windows 和沙箱](docs/使用手册.md)，双击 [打开子代理工作台.cmd](windows/打开子代理工作台.cmd)，在「设置 → 站点与限额」登记模型站点 |
| 已有助手和站点 | 首页「开始工作」写下任务 →「导入工作区」→ 选择文件夹或粘贴路径 →「导入并开始」 |
| 接着处理主端的草稿 | 打开原任务 →「核对并导入工作区」或「导入或复用工作区」。只想上传一次可用「选择或拖入本地目录」 |
| 更换项目、调整权限或取消授权 | 首页「管理工作区」→「项目设置」或「撤销授权」 |
| 迁移助手说明和技能 | 「独立助手」→「技能与 AGENTS.md」→「导出已勾选内容」。在目标助手点「导入说明或迁移包」，选择站点再保存 |
| 让 Codex 改文件、运行测试 | 选「修改并测试」并允许直接执行。交互任务会自动开启 `exec_command` 和 `write_stdin`。在「本次工具」查看原生命令与 `apply_patch` 状态 |
| 使用原生 Codex | 运行中的「终端」→「接管」→ 输入 `/` 打开菜单。用 `/skills` 或 `$` 选择技能，改模型请到「任务设置 → 本次设置」 |
| 找到当前数据目录 | 「设置 → 保存位置与 WSL」。新安装优先使用可用的 `D:\CodexWorkersV2`，已有任务库保持原位置 |

**什么时候问我** 可选「自动开始」「运行命令前问我」「每次开始前问我」。首次直接导入默认选「修改并测试」和「自动开始」，以助手权限为限。自动开始后，这位助手在授权范围内可重复读取筛选后的最新项目文件并发起付费请求。若只想保存项目，留空任务要求再点「保存工作区」。

**选择可发给站点的内容。** 任务正文、已选说明、文件内容和工具结果可能发给所选模型站点，网关也可能转发给上游。不要加入密钥、登录态或未经许可的材料。即使隔离沙箱断网，模型请求仍会发出。重试、取消或中断的请求也可能计费。Relay 不掌握站点余额。

## 前置条件

工作台前端与运行依赖已随包打包，不需要单独执行 `npm install`。

| 使用方式 | Windows 本机要求 | 额外环境要求 |
|---|---|---|
| 仅查看工作台与起草任务 | Windows、PowerShell 7（`pwsh.exe`）、Node.js ≥ 24 | 无需安装插件、WSL 或模型账号，不发送推理请求 |
| 连接本机回环网关（查看或准备） | 上述本机要求 | 支持 OpenAI Responses 流式接口（`POST /v1/responses`）的网关。已配置的本机 Magpie 可随 Relay 启动 |
| 运行真实交互任务与隔离沙箱 | 上述本机要求 | WSL2 Ubuntu `amd64`（普通 Linux 用户、`systemd` 用户服务、`bwrap`、`systemd-run`、`apt-get`、`dpkg-deb`、`flock`、`libseccomp2`、Python ≥ 3.11、内核支持 Landlock ABI 3，回环测试需 ABI 4+），以及本机 DPAPI 密钥或本机回环网关 |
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

如果本机此前安装过 2.0 插件，启动器会优先打开已安装的插件缓存。想直接从这次新解压的目录启动，先在原工作台保存任务并停止后台，再运行带 `-Local` 参数的启动器，核对控制台输出的版本和入口路径：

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

### 5. 导入一次，以后直接派单

在首页输入任务，例如「检查测试失败的原因，修改副本后重新测试」。点「导入工作区」，选目录、助手和站点。需要控制材料时，点「预览文件和项目说明」，查看跳过的文件、勾选需要的项目说明。选「每次开始前问我」会显示「导入并核对」。其他方式可点「导入并开始」。

**大文件或 3D 项目**　在「导入工作区」或首页「项目设置」将「副本容量」改成「大工程」，保存后每次派单自动沿用。默认标准档沿用 500 个文件、单个 32 MiB、总计 64 MiB。大工程档允许 10000 个文件、单个 8 GiB、总计 16 GiB。「自定义容量」最多可设置 20000 个文件、单个 16384 MiB、总计 65536 MiB。每个任务保存独立加密快照，请为任务库和 WSL 分别留出复制空间。变更回收仍限 500 个文件、单个 32 MiB、总计 64 MiB。

以后在首页选已有工作区即可复用。主端也可按[项目派单示例](ARCHITECTURE.md)引用工作区名称。若只需要一次性副本，用「新建任务 → 副本内执行」选择或拖入文件夹。浏览器一次上传最多 500 个文件、单文件 32 MiB、合计 64 MiB。超限时可跳过大文件，助手无法使用被跳过的素材。

答复后立即释放站点名额，历史和成果保留。要继续就发下一条消息。默认空闲 10 分钟后，符合条件的交互终端自动休眠。到「变更与测试」核对差异和测试结果后再决定是否合并。

## 本机数据

| 内容 | 本机默认位置 | 说明 |
|---|---|---|
| 任务库、副本、本地记忆与监测记录 | 首次优先 `D:\CodexWorkersV2`，不适用时回到 `%LOCALAPPDATA%\CodexWorkersV2` | 可在「设置 → 保存位置与 WSL」迁到独立空目录。WSL 虚拟磁盘另行管理 |
| 本机设置、客户端授权和存储位置记录 | `%LOCALAPPDATA%\CodexWorkersV2` | 随 Windows 用户保留 |
| Windows DPAPI 密钥库 | `%LOCALAPPDATA%\CodexWorkerVaultV2` | 由 Windows DPAPI 按当前用户加密保存（`.dpapi` 与 `.bak`），不随任务目录迁移 |
| 旧版 1.1.0 数据 | `%LOCALAPPDATA%\CodexWorkers` | 与 2.1.3 完全分开，互不覆盖 |

## 文档导航

- 入门与参考：[使用手册](docs/使用手册.md) · [功能说明](docs/功能说明.md)
- 沙箱、调度与排查：[沙箱与材料](SANDBOX.md) · [调度与用量](SCHEDULING.md) · [故障排查](TROUBLESHOOTING.md)
- 本机网关接入：[本机回环网关与 Magpie](LOCAL-GATEWAY.md) · [Magpie 轮次适配与开源许可](MAGPIE.md)
- 记忆、扩展与兼容：[本地记忆](MEMORY.md) · [扩展与规则](EXTENSIONS.md) · [配置兼容清单（106 项）](../src/config/COMPATIBILITY.md)
- 多端接入与运维：[受限客户端指南](clients/README.md) · [架构与接口](ARCHITECTURE.md) · [模块维护](MAINTENANCE.md) · [升级与回退](MIGRATION.md) · [第三方声明](https://github.com/iuhh-sull/Relay-Workers/releases/tag/v2.1.3)

## 已验证范围与限制

本轮工作区、技能与终端的联调使用 Linux、Chromium、官方 CLI 和本机模拟站点。

Windows 真机部署、真实 WSL2 镜像构建与执行、Windows DPAPI 实际加解密、真实上游付费站点稳定性，以及真机 Magpie 和第三方客户端的在线会话，仍需在获授权的目标主机上实际核对。当前不包含原生 Linux 或 macOS 后端。
