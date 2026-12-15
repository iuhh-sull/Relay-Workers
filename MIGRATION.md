# 试用、更新与回退

## 先保留可用环境

在新目录解压 2.0 包。双击「本地演练.cmd」无需安装插件，使用独立的 `CodexWorkersV2-Demo` 数据目录。正式 2.0 工作台使用 `CodexWorkersV2`，1.1.0 继续使用 `CodexWorkers`。三个目录位于 Windows 当前用户的 LocalAppData 下。工作台关闭后仍可保留任务和队列，刷新前请保存尚未排队的草稿。

更新或切换前，先核对任务、待发消息、回执、文件副本和测试结果。让正在执行的任务正常结束，或者保留原会话等它完成。主端和工作台进程可能仍运行旧代码，磁盘更新不会让当前会话自动换成新版本。避免在同一主会话中同时启用两个版本的同名 Skill。

## 更新或恢复 2.0 运行文件

在已核验的新包根目录打开 PowerShell 7。下列操作使用本机 Codex CLI，支持 `codex.exe` 和 npm 的 `codex.cmd`。

~~~powershell
.\manage.ps1 -Action Check
.\manage.ps1 -Action Update
.\manage.ps1 -Action Check
~~~

第一次检查会将新包与已安装文件比较，有版本差异时可能提示未通过。更新前请确认软件来源和已有安装的完整性。Update 仅对相同注册清单和文件集合逐文件替换。已有文件完整性异常、目录含链接或清单结构改变时会停止。清单结构变更需在安排好现有会话后，用原包注销旧插件，再从新包重新安装。

更新前会把已安装的市场副本和插件缓存备份到 `CodexWorkersV2\runtime-backup-日期-时间-毫秒`。恢复时在 2.0 包根目录运行以下命令，将备份名替换成 Update 实际输出的名称。

~~~powershell
.\manage.ps1 -Action RestoreRuntime -Name 'runtime-backup-20261215-123456-789'
~~~

RestoreRuntime 校验指定备份中的插件缓存，用它恢复市场副本和缓存，并为替换前的运行文件再留一份备份。恢复后可从对应旧包目录运行 Check。保留与该版本匹配的安装包和说明。恢复运行文件不会回退数据库、任务、用户配置或 WSL 镜像。

SetupSandbox 在 WSL 默认 Ubuntu 的 `~/.local/share/relay-workers-v2` 中构建独立镜像。构建与组件更新使用同一把锁。CLI 安装、隔离环境和终端自检都通过后才切换 `current`。已有镜像保存为 `previous`。如需恢复上一个镜像，待已有任务保存后，从 2.0 主端调用 `worker_components`，参数为 `{"action":"rollback"}`。等待构建结束并用 `{"action":"check"}` 确认环境。再次运行 SetupSandbox 会按选定的组件组重新生成镜像，额外安装的组件按需重新添加。

## 切回 1.1.0

1. 保留原版安装目录、数据和独立回退包。先从旧版包目录执行 `.\manage.ps1 -Action Check`。若旧版还未安装，请用旧版说明在独立目录核验并安装。旧版本只使用它自己的数据、配置与启动脚本。
2. 确认旧版可用后，按需从 2.0 包目录执行 `.\manage.ps1 -Action Remove`。这会注销 2.0 插件和市场，保留任务、凭据和隔离镜像。若只试过本地演练，无需注销。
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

历史配置不会启用，历史任务不能启动，命令和补丁不会执行。若需回退，保留 V2 数据，使用原 1.1.0 插件和原数据目录。开发副本可在独立目录还原 development/baseline/1.1.0 并按同级 1.1.0.sha256 逐文件核对。安装和切换由用户决定。
