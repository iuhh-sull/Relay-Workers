# 工作区 CLI、镜像、算力与隔离编排参考

## 直接在工作区运行 CLI

默认使用项目或镜像里已有的 Linux 工具。新建自动执行项目默认开启工作区 CLI。授权后可直接运行项目脚本、二进制、测试和构建工具，无需用户接管终端或逐个注册软件。先看 `worker_discover(view="list")` 返回的已有项目及权限。已有项目沿用原授权，复用时省略 `preset`，避免重置细项。

- **首次登记预设 `preset`**：只读审查为 `review`，标准开发为 `standard`，自主分工和公开检索为 `autonomous`。用户明确授权全开时可用 `worker_run({folder:"D:/Projects/demo",task:"构建并测试",preset:"all_allow"})`（包含直接执行、公开搜索、子代理、白名单下载、GPU 探测、独立渲染和默认持久开发；合并回原目录仍按工作区设置）。
- **自定义算力 `compute`**：示例 `compute:{agents:{max_threads:3,max_depth:2,concurrency:3},memory_gib:16,cpu_auto:true,workspace_cli:true,packages:true}`。并发包含父请求；子代理继承文件、工具和站点范围，费用计入父任务总预算。项目文件可用 `include`、`ignore`、`selected_files` 和 `lock_manifest` 限定，锁定后不增补未选文件。
- **白名单软件源通道**：已授权下载时，pip、npm 使用任务内软件源通道；其他程序可从 `$RELAY_REGISTRY_URL/域名/路径` 下载公开依赖。仅使用已授权的公开 HTTPS 域名，不要发送凭据、项目内容或隐私路径。

## 自定义镜像与 GPU / Cycles 渲染

- **检查与构建镜像**：缺少命令时先查 `worker_admin({area:"images",params:{op:"list"}})`。旧镜像缺包管理器或 GPU 目录，可一次调用 `worker_admin({area:"images",params:{op:"ensure",name:"devtools",package_managers:true,gpu_runtime:true}})`，按需附加 `packages:["ffmpeg"]`、`pypi:["six==1.17.0"]` 或 `blender:true`。新建独立镜像默认从 `default` 派生，不要为无关任务下载大型软件。
- **轮询与合入**：镜像操作返回 `running` 时等 `retry_after_ms`，将返回的 `poll` 作为同一入口的 `params`。收到 `completed` 后把返回的 `compute` 合入本次 `worker_run` 的 `compute`。已有任务优先在原编号保存检查点再切换，旧版本继续可用。支持 `check` 检查更新、`update` 更新指定镜像、`rollback` 回退指定镜像。
- **核对实际算力**：用 `worker_inspect({job_id,view:"usage"})` 或 `diagnostics` 核对实际运行的 `applied_compute`、`compute_warnings`、`image_commands`、`resources` 和子代理用量。软件源通道与安装的包管理器分开核对；GPU 以实际程序回执为准。单帧 Cycles 可用 `worker_control({op:"render",params:{op:"probe",job_id}})` 检测，未经用户许可不要恢复暂停的任务。

## 原生命令与 `functions.exec` 隔离编排

- 交互式「副本内执行」允许直接执行且隔离检查通过时，自动提供 Codex CLI 官方 `exec_command` 和 `write_stdin`。逐条确认模式用 `box.run` 提交 `argv`。读写和执行任务可用 `apply_patch`，由 Relay 核对权限后调用 Codex 官方补丁引擎；只读任务不可用。
- 在已授权的隔离副本中，`access="exec"` 且命令免逐条审批时，隔离检查通过并启用原生命令后，`functions.exec` 的 JavaScript 在隔离进程中运行，可用变量、数组方法、异常处理和工具结果编排后续调用。
- 在 `tool_status.parallel_steps=true` 时，可用 `Promise.all` 并行执行独立命令和读取。写入工具按提交顺序执行，可能同时改动同一文件的命令请依次 `await`。收到 cell ID 时用 `functions.wait` 续等，指定 `terminate=true` 停止该单元。按回执从失败处接续，避免重做已完成的修改。逐条审批、只读及写入模式仍用静态参数。公开搜索须由工具声明并取得授权。
- 读取副本中的渲染图可用 `image(await tools.view_image({path:"render.png"}))`，不要外发未经授权的材料。
- 公开搜索调用示例：
  ```json
  {"bundle":"artwork","task":"按公开文档核对网格接口","access":"read","selected_files":["scripts/mesh.py"],"network":"public-search"}
  ```
