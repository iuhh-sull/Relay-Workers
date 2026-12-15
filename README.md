> **2.0 试用包**　请先阅读 [快速试用](DEMO.md)。本包未完成 Windows、WSL 和真实站点验收。

# Relay Workers 2.0 本地助手

[按任务划定权限](SANDBOX.md) · [多客户端入口](clients/README.md) · [独立维护和回退](MAINTENANCE.md)


本包可独立解压。工作台和 MCP 共享本机的任务、消息和助手配置。主端负责选择必要材料、审查权限、核实执行结果并决定是否合并。插件只保存回传的副本与证据。部署和切换版本由用户决定。

想先试完整流程，可双击「本地演练.cmd」。见 [快速试用](DEMO.md)。

## 第一次使用

先把 2.0 压缩包解到新的本地目录，保留其中的隐藏目录。用默认安装在 Program Files 目录的 PowerShell 7 在解压根目录运行。需要 Windows 上的 Node.js 24 或更高版本、支持本地插件的 Codex CLI。工作台和依赖已打包，无需安装 npm 依赖。请保留 1.1.0 的安装目录和数据。

先核对压缩包的 SHA-256 与随包清单，再校验解压后的内容。散列只能验证文件一致性，交付来源需另行确认。

~~~powershell
Get-Content -LiteralPath .\SHA256SUMS | ForEach-Object {
    $hash, $file = $_ -split '  ', 2
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash -ne $hash) { throw "文件不一致 $file" }
}
node.exe --check .\plugins\relay-workers\server.mjs
pwsh.exe -NoProfile -File .\Open-Workbench.ps1
~~~

只查看工作台无需启动模型。可以创建助手，查看配置目录，新建公开文本草稿。新建默认选星驰。交互任务在本人确认前不会向渠道提交模型任务。工作台地址只用于本机，勿分享。已安装时打开脚本优先使用已安装的 2.0 包。与外层独立终端启动器的版本相互独立。

### 用户选择安装时

在普通用户 PowerShell 7 中执行。Install 注册本地市场 relay-local-v2 和 relay-workers-v2 MCP。管理脚本在变更 Codex 配置前备份配置。安装后重新打开 Codex，确认插件名和启用状态。不要在同一个主会话混用两个版本的同名 Skill。

~~~powershell
.\manage.ps1 -Action Install
.\manage.ps1 -Action Check
~~~

Check 核对插件、运行文件和 MCP 注册，不调用模型。更新用 Update。卸载用 Remove，保留任务数据、凭据和镜像。版本回退请查看 [迁移指南](MIGRATION.md)。本包中的 manage.ps1 属于 2.0，旧版有自己的管理脚本。

交互执行使用独立 WSL Ubuntu amd64 镜像。默认 WSL 发行版需能通过 /mnt/<盘符> 访问解压目录。预先准备普通 WSL 用户、systemd 用户服务、bubblewrap、APT、dpkg 和 Python 3.11 以上。SetupSandbox 会下载 Ubuntu 签名源组件和指定版本的官方 Linux CLI，需允许相应下载。按需要选择 base、data、media、graphics、docs、dev 或 extended。使用公开组件，不索要个人软件许可证。

~~~powershell
.\manage.ps1 -Action SetupSandbox -Groups base
.\manage.ps1 -Action Configure
~~~

Configure 在独立数据目录准备 profiles.json，保留已有文件。该文件只应保存渠道地址、凭据名称和角色配置。需要连星驰时，由本人在本机安全提示框输入已授权凭据。不要在命令行、任务、聊天或日志中粘贴真实值。

~~~powershell
.\manage.ps1 -Action SetKey -Name XINGCHI_API_KEY
~~~

## 派单、接手和追问

1. 打开「助手」创建或选择助手，再建任务。核对星驰、gpt-6.3-astra、角色、强度和工具。仅使用本人允许的渠道。KEY RUO 是单独选项，不会因为 503 自动启用。
2. 文字问题用纯文本。公开检索只用已批准的公开问题。需要文件时可以在工作台勾选副本，也可由可信主端在 inbox 子目录中用 selected_files 逐一指定。原项目、凭据、个人资料、私有记录与无关的历史留在本地。命令类工具会取得隔离副本内的通用执行能力。
3. 核对待发送的内容后，由本人在工作台确认，或用独立终端按 Enter。独立终端只接受待确认任务。工作台输入框用 Enter 发送或排队，Shift + Enter 换行。中文输入法选词时按 Enter 只确认候选词。终端接管后可直接向官方客户端输入，归还后恢复观察。关闭网页不会取消任务。
4. 在「配置」里查看任务档位、CLI 请求、实发和上报。启动前可修改本次档位并重新核对。在线答复后，接管终端，使用「改档」授权下一轮，在官方 CLI 里选同一档位并发送下一条。保持接管直至请求被核对。标题请求不消耗授权。原生 Persistent 可能发出 disabled，实际强度不能由这个字段单独确定。官方 CLI 0.177.4 的 Ultra 轮次元数据为 ultra，线上的请求字段可能是 xhigh。仅在同一模型的轮次记录匹配时允许这一表示。
5. 运行中将消息排入队列。下轮发送前可以修改、排序或撤回。投入终端缓冲后仍需客户端回执。结果不明时先查看终端再决定如何处理。草稿仅保存在当前页面内存，刷新前请排队。插话、停止当前轮、原生压缩仅在已授权的协议连接提供对应能力时启用。
6. 在变更页按文件下载副本。工作台会核对任务、答复轮次和文件 SHA-256。再从变更、测试和日志核对成果，填写约定的测试命令与范围。先看冲突、哈希、测试退出码和未验证项，再由主端审查合并。不要自动运行回传脚本。答复后可继续追问，保存并结束才会请求释放。空闲十分钟且保存、消息、控制权和回执均允许时可休眠。

## 主端调用示例

仅准备公开草稿。实际调用 worker_spawn 时为每次新提交生成唯一 operation_id。重试同一操作时沿用原编号和参数。

~~~json
{
  "task": "独立检查公开示例中的单位换算并说明依据",
  "provider": "xingchi",
  "approved_providers": ["xingchi"],
  "model": "gpt-6.3-astra",
  "role": "reviewer",
  "classification": "public",
  "workspace": "text",
  "tools": [],
  "fallback": false,
  "operation_id": "example-unique-submission-1",
  "expected_version": 0
}
~~~

worker_wait 和 worker_wait_any 用于等待，worker_events 从上次已读事件增量获取。调用等待超时不结束任务。worker_batch 支持独立并行任务，依赖任务使用 worker_enqueue。未指定任务时间、轮次或令牌总预算时不强制设置这些预算。各站服务限制、隔离资源、协议超时和单次输入大小限制另行生效。

## 能力范围与资料

- [兼容清单](COMPATIBILITY.md) 对照 106 项配置。当前适配模型、推理档位和五项 CLI 参数。其余项目按清单保存或由沙箱固定，不能据此推断已生效。
- [调度与统计](SCHEDULING.md)、[本地记忆](MEMORY.md)、[扩展开发](EXTENSIONS.md)、[Magpie 适配](MAGPIE.md)。
- [架构与接口](ARCHITECTURE.md)、[故障处理](TROUBLESHOOTING.md)、[旧版导入和回退](MIGRATION.md)。

本版本在隔离环境进行了本地模拟。官方 Linux CLI 0.177.4 已在真实伪终端与本机模拟响应下验证。实际 Windows 安装、WSL 镜像、DPAPI 与渠道回执需在获授权的目标环境核对。没有用真实账户验证计费、并发或站点轮次限制。
