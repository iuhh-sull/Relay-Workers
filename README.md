# Relay Workers 2.0.1

把筛选过的任务和副本交给外部助手，原项目由你或可信主进程保管。助手可以在独立工作区写代码、做建模、运行测试或查询公开资料。你可以中途接管、改权限、续接原任务，最后逐项取回成果。

**先确认哪些材料可以离开本机。** 模型站点可能留存任务正文、文件内容、命令结果和交互轨迹。不要交付私有资料、登录态、凭据或未经核对的目录。即使容器断网，模型请求仍会把获准内容发往所选站点。

## 第一次使用

1. 在 Windows 新目录完整解压，保留隐藏目录。使用 Node.js 24 或更高版本和 PowerShell 7。按[使用手册](release/docs/使用手册.md)核对 [SHA256SUMS](https://github.com/iuhh-sull/Relay-Workers/releases/tag/v2.0.1)。已安装过 2.0 的用户先看[升级与回退](release/MIGRATION.md)，启动器优先打开已安装的插件。要从本次解压目录启动，请先在原工作台保存任务并停止后台，再运行 `.\Open-Workbench.ps1 -Local`，核对输出中的版本和入口路径。
2. 双击 [打开子代理工作台.cmd](release/windows/打开子代理工作台.cmd) 或运行 [Open-Workbench.ps1](release/windows/Open-Workbench.ps1)。只看工作台、建助手、登记站点和起草任务无需安装主端插件。不要分享本机工作台地址。
3. 通用安装包不预置模型站点。已有本机配置继续有效。首次使用请在「设置 → 站点与限额」登记兼容 OpenAI Responses 流式接口的公开 HTTPS 地址或[本机回环网关](release/LOCAL-GATEWAY.md)。填写自己的站点编号与默认模型。本文中的 `my-provider` 和 `your-model-id` 都是占位符。登记只写入本机。
4. 本机回环选用占位鉴权时可直接测试目录。使用密钥时，展开站点的「在本机设置凭据」，复制生成的绝对路径命令，在 PowerShell 7 中运行。插件缓存会直接调用对应的 `vault.ps1`。只在本机安全提示中输入密钥。「已配置」表示存在本机凭据文件。「测试目录连通」会访问所选站点的模型目录，不能证明模型调用成功。
5. 交互助手需要 WSL 2 的 Ubuntu amd64、普通 Linux 用户、systemd 用户服务和隔离镜像。默认发行版不合适时，先设置 `$env:RELAY_WSL_DISTRO` 为实际发行版名称，再从同一终端启动工作台和安装脚本。

~~~powershell
.\manage.ps1 -Action SetupSandbox -Groups base
.\Open-Workbench.ps1
~~~

6. 在「独立助手」选择或创建助手。新建任务时核对站点、模型、推理档位、角色和权限。只添加可公开或已批准的副本。可点「选择文件夹」或拖入文件夹，工作台会在本机应用各级 `.gitignore`、`.relayignore` 和 `.relayprivacy`。还可另行导入忽略文件。核对规则份数和保留清单，排除项不进入助手工作区。需要 Python、Node 等实操时选「副本内执行」，可选逐条确认。公开检索独立控制，命令环境无法访问外网。若需要跑 HTTP 集成测试，可在「设置 → 沙箱资源与测试」单独开启沙箱内部回环。
7. 点「创建并核对」，查看发送内容和范围，由本人确认启动。非排队任务可勾选「在这里核对并启动」，直接在表单里核对。首次可用公开小文件，要求助手读入内容、写入结果、用 Python 回读。在「运行与恢复 → 执行明细」和「变更与测试」检查工具回执、文件摘要与退出码，再自行验收或要求返工。

## 日常操作

- 在原任务的「任务设置 → 本次工具」中调整列目录、读、写、命令和公开检索。撤销任一文件权限会联动关闭通用命令。新开权限需要本人确认，固定在启动时的工具需单独重载当前任务。
- 在「终端」接管或归还托管终端。独立终端的待发消息请复制到原终端并亲自发送。工作台收到对应回执后才标记送达。
- 需要持续记录连接情况时，在「设置 → 连接监测」开启每次使用时自动监测。默认关闭。遇到中断先核对工具和投递回执，详见[故障排查](release/TROUBLESHOOTING.md)。
- 安装主端 MCP 时，在核对过的完整解压目录执行 `.\manage.ps1 -Action Install` 和 `.\manage.ps1 -Action Check`，重启主端后核对 `relay-workers-v2`。第三方客户端按[受限授权指南](release/clients/README.md)绑定任务或单个站点与模型。

## 资料

- [使用手册](release/docs/使用手册.md) · [功能说明](release/docs/功能说明.md) · [沙箱与材料](release/SANDBOX.md) · [调度与用量](release/SCHEDULING.md)
- [本地记忆](release/MEMORY.md) · [扩展与规则](release/EXTENSIONS.md) · [配置兼容](src/config/COMPATIBILITY.md) · [本机网关接入](release/LOCAL-GATEWAY.md) · [Magpie 轮次适配与许可](release/MAGPIE.md)
- [架构与接口](release/ARCHITECTURE.md) · [模块维护](release/MAINTENANCE.md) · [迁移和回退](release/MIGRATION.md) · [第三方声明](https://github.com/iuhh-sull/Relay-Workers/releases/tag/v2.0.1)

默认数据目录为 `%LOCALAPPDATA%\CodexWorkersV2`，可通过「设置 → 保存位置与 WSL」迁移任务。凭据仍由 Windows DPAPI 单独保存在 `%LOCALAPPDATA%\CodexWorkerVaultV2`。已有进程不会自动换成新版本。Linux 官方 CLI 配合本机模拟响应的验证范围见[功能说明](release/docs/功能说明.md)。实际站点、账户能力、Windows 和 WSL 镜像需在目标环境核对。
