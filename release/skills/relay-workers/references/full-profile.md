# 完整模式（RELAY_MCP_PROFILE=full）映射参考

当 MCP 服务设置环境变量 `RELAY_MCP_PROFILE=full` 并重启后，服务暴露 40 个独立工具（不再使用默认的 12 个分组入口）。高层快捷入口 `worker_run`、`worker_continue` 和 `worker_collect` 在两种模式下保持一致，项目授权、短摘分页与回收规则完全相同。

## 默认 12 入口到完整 40 工具的对应关系

| 默认分组入口 | 完整模式独立工具 | 参数变化说明 |
|---|---|---|
| `worker_run` / `worker_continue` / `worker_collect` | 原名保留 | 参数完全一致 |
| `worker_discover` | `worker_list`、`worker_health`、`assistant_list`、`assistant_capabilities` | 去掉 `view` 字段，其余过滤参数照常传入 |
| `worker_spawn` | `worker_spawn`、`worker_batch`、`worker_enqueue` | 去掉顶层 `op`；工作区兼容快捷操作仍保留在 `worker_spawn` 的 `op="project"` |
| `worker_wait` | `worker_wait`、`worker_wait_any` | 单任务用 `worker_wait`，多任务等任一完成用 `worker_wait_any` |
| `worker_inspect` | `worker_status`、`worker_events`、`worker_result`、`worker_usage`、`worker_diagnostics`、`worker_review`、`worker_verify` | 去掉 `view`；`worker_review` 与 `worker_verify` 保留各自的 `op` |
| `worker_message` | `worker_message`、`worker_queue` | 自动追问用 `worker_message`；查回执与队列操作改用 `worker_queue`（保留 `op`） |
| `worker_control` | `worker_control`、`worker_pause`、`worker_resume`、`worker_retry`、`worker_cancel`、`worker_close`、`worker_compact`、`worker_checkpoint`、`worker_recover`、`worker_handoff`、`worker_render` | `worker_pause`/`worker_resume` 等独立工具去掉外层 `op`；`worker_control` 本身保留 `op`（`status`/`sync`/`retry_mode`/`stop_retry`）；`worker_render` 直接传 `params` 中的字段 |
| `worker_admin` | `assistant_create`、`assistant_config`、`worker_permissions`、`worker_extensions`、`worker_components`、`worker_images` | 去掉 `area` 和外层 `params`，直接传原 `params` 内部字段（`assistant_config`/`worker_permissions` 等保留各自的 `op`/`action`） |
| `worker_panel` / `worker_memory` | 原名保留 | `worker_memory` 保留各自的 `op` |
