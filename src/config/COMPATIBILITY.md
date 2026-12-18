# Codex 0.177.4 配置兼容性清单

以同目录 codex-0.177.4.json 为准。原规范与许可来自 OpenAI Codex 的 rust-v0.177.4 标签。共 106 项，机器可读详情见 `worker_discover` 的 `view=capabilities`（完整模式为 `assistant_capabilities`）。null 表示规范列出的未设置值。已知的客户端后备值按原规范说明列示。

交互式站点使用隔离 CLI。表内标注的是适配范围。模型、推理档位需在新任务中依次核对任务快照、CLI 请求、实际发送值与上游报告值。未连接真实渠道。其他配置可按规范预览和保存，沙箱的启动策略始终优先。

| 序号 | 名称 | 说明 | 类型 | CLI 默认值 | Relay 默认值 | 风险 | 交互式站点的适配情况 |
|---:|---|---|---|---|---|---|---|
| 1 | agents | 设置原生多助手的线程、角色与并发限制 | object | 规范未列出，需由客户端判定 | 默认关闭，使用 compute.agents 设置数量、深度和并发 | 高 | 在工作区或任务资源中设置，启动时应用 |
| 2 | allow_login_shell | 允许 Shell 工具使用登录环境 | boolean | true | 原生命令关闭登录 Shell | 高 | 按沙箱启动策略固定 |
| 3 | allow_symlinked_codex_home | 允许 macOS 沙箱通过符号链接写入配置根目录 | boolean | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 4 | analytics | 控制客户端统计上报，独立于自定义遥测导出 | object | 规范未列出，需由客户端判定 | {"enabled":false} | 高 | 按沙箱启动策略固定 |
| 5 | approval_policy | 决定命令执行前何时请求批准 | string\|object | 规范未列出，需由客户端判定 | 默认 on-request，原生命令由 Relay 检查权限，CLI 用 never | 高 | 按沙箱启动策略固定 |
| 6 | approvals_reviewer | 指定升级审批请求的审核方 | string | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 7 | apps | 按应用限制可用操作与授权方式 | object | null | 关闭 | 高 | 按沙箱启动策略固定 |
| 8 | apps_mcp_product_sku | 指定宿主管理的应用 MCP 请求所用产品标识 | string | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 9 | audio | 选择实时对话的本机输入与输出音频设备 | object | null | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 10 | auto_review | 为自动审批检查器提供审核规则 | object | null | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 11 | background_terminal_max_timeout | 限制后台终端单次轮询等待时间，单位为毫秒 | integer | 300000 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 12 | browser_use | 配置浏览器操作能力及运行环境 | object | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 13 | chatgpt_base_url | 覆盖 ChatGPT 服务地址 | string | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 14 | check_for_update_on_startup | 启动时检查 CLI 更新 | boolean | true | false | 常规 | 按沙箱启动策略固定 |
| 15 | cli_auth_credentials_store | 选择客户端认证信息的存储后端 | string | file | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 16 | cloud | 设置云端功能参数 | object | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 17 | code_mode | 设置代码模式会话选项 | object | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 18 | compact_prompt | 覆盖上下文压缩的提示词 | string | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 19 | computer_use | 配置桌面交互能力 | object | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 20 | daybreak | 设置新会话和非交互请求的 Daybreak 偏好 | boolean | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 21 | default_permissions | 选择默认权限方案，可引用具名配置 | string | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 22 | desktop | 保存桌面应用专用配置 | object | null | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 23 | developer_instructions | 为模型附加开发者指令 | string | null | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 24 | disable_paste_burst | 关闭连续粘贴识别，兼容旧配置 | boolean | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 25 | experimental_compact_prompt_file | 从指定文件加载实验性压缩提示词 | string | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 26 | experimental_realtime_start_instructions | 替换实时对话启动指令 | string | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 27 | experimental_realtime_webrtc_call_base_url | 覆盖实时 WebRTC 通话地址 | string | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 28 | experimental_realtime_ws_backend_prompt | 覆盖实时 WebSocket 后端提示词 | string | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 29 | experimental_realtime_ws_base_url | 覆盖实时 WebSocket 地址 | string | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 30 | experimental_realtime_ws_model | 指定实时 WebSocket 模型 | string | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 31 | experimental_realtime_ws_startup_context | 替换实时 WebSocket 启动上下文 | string | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 32 | experimental_thread_store | 选择实验性线程存储方式 | object | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 33 | experimental_use_unified_exec_tool | 切换实验性统一执行工具 | boolean | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 34 | features | 按名称开启或关闭客户端特性 | object | null | 允许直接执行时开启 Shell 和统一执行，按任务启用多助手，关闭应用、插件、钩子、目标、图像生成与记忆 | 高 | 按沙箱启动策略固定 |
| 35 | feedback | 允许收集和提交反馈 | object | {"enabled":true} | {"enabled":false} | 常规 | 按沙箱启动策略固定 |
| 36 | file_opener | 选择终端中可点击文件链接的打开方式 | string | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 37 | forced_chatgpt_workspace_id | 限制可登录的 ChatGPT 工作区 | string\|array | null | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 38 | forced_login_method | 限定可用的登录方式 | string | null | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 39 | ghost_snapshot | 兼容旧版工作区快照设置 | object | null | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 40 | goals | 设置长期目标功能 | object | 规范未列出，需由客户端判定 | 关闭 | 常规 | 按沙箱启动策略固定 |
| 41 | hide_agent_reasoning | 隐藏助手推理事件 | boolean | false | 未覆盖 | 中 | 隔离 CLI 启动参数，需核对客户端支持 |
| 42 | history | 设置命令历史的保存策略和容量 | object | {"max_bytes":null,"persistence":"save-all"} | {"persistence":"none"} | 常规 | 按沙箱启动策略固定 |
| 43 | hooks | 定义生命周期钩子及启用范围 | object | 规范未列出，需由客户端判定 | 关闭 | 高 | 按沙箱启动策略固定 |
| 44 | include_apps_instructions | 在上下文中加入应用使用说明 | boolean | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 45 | include_collaboration_mode_instructions | 在上下文中加入协作模式说明 | boolean | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 46 | include_environment_context | 向模型提供环境上下文 | boolean | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 47 | include_environment_context_time | 在环境上下文中加入时间 | boolean | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 48 | include_permissions_instructions | 在上下文中加入权限说明 | boolean | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 49 | instructions | 指定系统指令 | string | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 50 | log_dir | 指定文本与数据库日志目录 | string | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 51 | marketplaces | 登记插件市场来源 | object | {} | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 52 | mcp_enterprise_managed_auth | 设置企业托管的 MCP 身份认证 | object | null | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 53 | mcp_oauth_callback_port | 指定 MCP 登录回调端口 | integer | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 54 | mcp_oauth_callback_url | 指定 MCP 登录重定向地址 | string | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 55 | mcp_oauth_credentials_store | 选择 MCP 授权数据的存储后端 | string | auto | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 56 | mcp_optional_startup_grace_ms | 构建工具目录时等待可选 MCP 服务的毫秒数 | integer | 1000 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 57 | mcp_servers | 定义 MCP 服务、启动方式及工具范围 | object | {} | 按任务授权装配 box | 高 | 按沙箱启动策略固定 |
| 58 | memories | 选择记忆的生成、检索和保留方式 | object | 规范未列出，需由客户端判定 | 关闭 | 高 | 按沙箱启动策略固定 |
| 59 | model | 指定普通任务使用的模型标识 | string | 规范未列出，需由客户端判定 | 已授权渠道默认模型 | 中 | 依赖该站模型目录，尚无上游报告 |
| 60 | model_auto_compact_token_limit | 指定触发自动压缩的令牌阈值 | integer | 规范未列出，需由客户端判定 | 未覆盖 | 中 | 隔离 CLI 启动参数，需核对客户端支持 |
| 61 | model_auto_compact_token_limit_scope | 选择压缩阈值统计整个上下文或新增部分 | string | 规范未列出，需由客户端判定 | 未覆盖 | 中 | 隔离 CLI 启动参数，需核对客户端支持 |
| 62 | model_catalog_json | 启动时加载指定的模型目录文件 | string | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 63 | model_context_window | 覆盖模型上下文窗口的令牌数 | integer | 规范未列出，需由客户端判定 | 未覆盖 | 中 | 隔离 CLI 启动参数，需核对客户端支持 |
| 64 | model_instructions_file | 用指定文件替换模型内置指令 | string | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 65 | model_post_turn_compact_threshold_percent | 按可用上下文占比在答复后触发压缩 | integer | 规范未列出，需由客户端判定 | 未覆盖 | 中 | 隔离 CLI 启动参数，需核对客户端支持 |
| 66 | model_provider | 从提供商目录选择模型渠道 | string | 规范未列出，需由客户端判定 | relay | 高 | 按沙箱启动策略固定 |
| 67 | model_providers | 登记额外的模型提供商 | object | {} | 仅指定的隔离代理 | 高 | 按沙箱启动策略固定 |
| 68 | model_reasoning_effort | 选择模型目录声明的推理强度 | string | 规范未列出，需由客户端判定 | 按渠道，缺省由客户端选择 | 中 | 依赖该站模型目录，尚无上游报告 |
| 69 | model_reasoning_summary | 设置推理摘要的详细程度 | string | 规范未列出，需由客户端判定 | 未覆盖 | 中 | 隔离 CLI 启动参数，需核对客户端支持 |
| 70 | model_verbosity | 设置模型回答的详细程度 | string | 规范未列出，需由客户端判定 | 未覆盖 | 中 | 隔离 CLI 启动参数，需核对客户端支持 |
| 71 | notice | 记录已经确认的客户端提示 | object | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 72 | notify | 指定接收事件通知的外部命令及参数 | array | null | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 73 | openai_base_url | 覆盖内置 OpenAI 提供商地址 | string | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 74 | orchestrator | 设置编排器功能 | object | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 75 | oss_provider | 指定开源本地模型服务 | string | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 76 | otel | 配置 OpenTelemetry 日志、指标和追踪导出 | object | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 77 | permissions | 定义具名权限方案 | object | null | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 78 | personality | 兼容旧版回答风格偏好 | string | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 79 | plan_mode_reasoning_effort | 单独设置规划模式的推理强度 | string | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 80 | plugins | 按插件及市场标识管理启用状态 | object | {} | 关闭 | 高 | 按沙箱启动策略固定 |
| 81 | profile | 选择当前生效的配置档案 | string | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 82 | profiles | 定义可切换的配置档案集合 | object | {} | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 83 | project_doc_fallback_filenames | 未发现项目指令时依次查找的备用文件名 | array | [] | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 84 | project_doc_max_bytes | 限制读取项目指令文件的总字节数 | integer | 32768 | 0 | 常规 | 按沙箱启动策略固定 |
| 85 | project_root_markers | 指定向上查找项目根目录时的标记文件 | array | null | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 86 | projects | 配置各项目的信任与专属选项 | object | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 87 | realtime | 选择实验性实时会话版本及类型 | object | null | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 88 | responses | 配置 Responses 通信选项 | object | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 89 | responses_api_metadata | 附加由产品管理的请求元数据 | object | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 90 | review_model | 选择代码审查使用的模型 | string | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 91 | rollout_trace | 限制会话追踪保存的内容 | object | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 92 | sandbox_mode | 选择命令执行沙箱隔离等级 | string | 规范未列出，需由客户端判定 | 默认 read-only，原生命令在外层隔离容器内用 danger-full-access | 高 | 按沙箱启动策略固定 |
| 93 | sandbox_workspace_write | 限定工作区写入沙箱的目录与网络访问 | object | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 94 | service_tier | 请求指定的服务优先级 | string | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 95 | shell_environment_policy | 控制子进程环境变量的继承、过滤及覆盖 | object | {"exclude":null,"experimental_use_profile":null,"filters":null,"ignore_default_excludes":null,"include_only":null,"inherit":null,"set":null} | 原生命令使用本次任务的固定隔离入口 | 高 | 按沙箱启动策略固定 |
| 96 | show_raw_agent_reasoning | 显示原始推理事件 | boolean | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 97 | skills | 按技能文件路径配置启用状态 | object | 规范未列出，需由客户端判定 | 跳过宿主技能发现 | 高 | 按沙箱启动策略固定 |
| 98 | sqlite_home | 指定 SQLite 状态数据库目录 | string | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 99 | suppress_unstable_features_warning | 关闭不稳定功能提示 | boolean | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 100 | thread_unload_delay_secs | 设置无订阅线程在卸载前的等待秒数 | integer | 60 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 101 | tool_output_token_limit | 限制纳入上下文的工具输出令牌数 | integer | 规范未列出，需由客户端判定 | 未覆盖 | 中 | 隔离 CLI 启动参数，需核对客户端支持 |
| 102 | tool_suggest | 设置可供发现和建议安装的工具 | object | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 103 | tools | 控制内置工具功能开关 | object | 规范未列出，需由客户端判定 | 未覆盖 | 高 | 当前运行适配器不装配此项 |
| 104 | tui | 配置终端界面、交互与通知 | object | 规范未列出，需由客户端判定 | 未覆盖 | 常规 | 当前运行适配器不装配此项 |
| 105 | web_search | 选择禁用、缓存、索引或实时网络检索 | string | 规范未列出，需由客户端判定 | 默认 disabled，批准的检索任务 live | 高 | 按沙箱启动策略固定 |
| 106 | windows | 配置 Windows 特有的沙箱和运行选项 | object | null | 未覆盖 | 高 | 当前运行适配器不装配此项 |
