# 扩展登记与可信适配器

## 从登记到加载

1. 用 worker_extensions 的 preview 查看清单摘要、新增操作、工具、脚本、依赖、路径、网络、组件、运行环境及并发与超时变化。sha256 为核对过的文件字节摘要，digest 为规范化清单摘要。两者都使用 SHA-256。
2. 本人通过本机工作台的 local_extensions 提交 stage，再用 enable 启用。stage 和 rollback 得到的版本默认停用。写操作带 assistant_id、operationId 和 expectedVersion，版本冲突时重新核对。清单不执行下载、安装、启动命令或脚本。
3. worker_permissions 的 request 提交 scope 和绝对毫秒 expiresAt。本人核对后通过 local_permissions 的 approve 批准申请 id。narrow 可缩短期限，revoke 可撤销。MCP 不能自批。权限记录与扩展清单有各自的版本。
4. worker_extensions 的 list 和 inspect 返回 enabled 与 loaded。loaded 表示本进程曾为该启用世代成功加载说明或完成适配器调用，且该次授权仍有效。界面预览也能触发说明读取。此字段无法证明模型已经收到说明，也无法证明外部进程仍在线。本进程只为检查页缓存最近 512 条记录，按助手和扩展区分。重启后此展示缓存清空，已保存的任务说明回执仍可独立验证。

## 项目说明

说明类 Skill 与 Markdown 规则使用独立 UTF-8 文件。清单示例如下，提交前以文件实际字节的 64 位小写十六进制摘要替换示例占位符。

~~~json
{
  "id": "review-notes",
  "kind": "skill",
  "version": "1.0.0",
  "description": "检查变更时核对项目约定",
  "source": "project",
  "files": ["docs/SKILL.md"],
  "sha256": "<文件摘要>",
  "permissions": ["read"]
}
~~~

授权范围示例使用名为 example 的项目副本。实际助手、渠道和项目需与任务一致。

~~~json
{
  "project": "example",
  "provider": "keyruo",
  "purpose": "task-instructions",
  "source": "project",
  "tool": "review-notes",
  "operation": "read",
  "resource": "docs/SKILL.md",
  "digest": "<清单摘要>"
}
~~~

src/extensions/runtime.ts 的 loadInstructions(input, files) 仅读取已批准的项目快照 Map。input 含 assistant_id、project、provider 和 purpose。project 对应 job.bundle。无项目副本时返回空说明。加载器只允许清单声明一个 .md 文件，禁止附带脚本或依赖。每个文件最多 32 KiB，一次加载最多 64 KiB。读取前后不访问宿主目录。返回 text、receipts 和 issues。拒绝的文件不会进入 text。

向上游提交之前使用 checkInstructionReceipts(input, receipts) 复核同一组回执。撤销、过期、重新批准、禁用后重新启用、版本切换或授权范围变化都会使旧回执失效。核验失败时停止相关请求，重新预览并确认。说明回执含扩展编号、类别、清单摘要、文件摘要、启用世代、授权编号的摘要、时间戳及 mac 认证码。认证码由本地密钥通过 HMAC-SHA-256 生成，同时绑定助手、项目、渠道和用途。只要共享同一存储且原授权和版本仍然有效，多个并行任务及重启后的新进程可以验证各自的回执。旧开发版缺少 mac 的说明回执需重新加载并确认。

## 显式注入 MCP、Hook、Plugin 与执行规则

src/extensions/adapters.ts 的 bindAdapter(context, adapter) 只供受信任宿主在进程内调用。授权的 source 与 kind 相同，tool 是扩展编号，resource 是扩展内工具名，operation 是操作名，digest 是清单摘要。project、provider、purpose 和 assistant_id 来自宿主的实际任务。清单的 tools 和 permissions 必须分别包含工具名和操作名。

宿主传入固定 id、kind、已审查的 artifact 字节、实际已满足的 dependencies、tool、operation、Zod 输入输出校验器 input 与 output，以及 run(args, guard) 回调。宿主负责保证回调确实对应已审查的文件并在隔离环境执行。清单中的 network、paths、scripts 和 environment 仅用于审核。它们不赋予回调额外能力。请使用严格对象、枚举和字段范围限制参数。适配器不接收由模型提供的 JavaScript，也不会执行清单中的文件。

绑定成功后调用返回的异步函数，传入参数对象和可选 AbortSignal。成功时读取 ok、value、receipt。失败时读取 ok、reason、started。started 为真时，先检查副作用是否完成，禁止根据错误直接重试。Hook 的异常会被转换为固定原因，避免把内部错误原文写入任务。执行规则固定 tool 为 execpolicy、operation 为 check。宿主需注入官方执行规则检查器，并分别处理 allow、prompt 和 forbidden。遇到 prompt 应请求本人确认，forbidden 或检查异常应阻止操作。Markdown 规则只能提供文字说明。

- 输入与输出分别限制为 32 KiB 和 64 KiB 的 JSON，检查敏感字段与内容。超时默认 10 秒，上限 300 秒。每个进程按助手和扩展合并计算并发，默认 1，上限 32。
- 回调执行前和结果提交前重新核对启用世代及原授权。异步回调在每次真实操作前调用 guard.assertActive()，并将 guard.signal 传给支持取消的底层服务。
- 超时或取消会丢弃迟到结果。未终止的回调会继续占用名额，直至实际结束。同步阻塞或忽略取消的回调无法由同一 JavaScript 进程强制终止。多进程并发、强制终止、网络和文件访问边界由宿主适配器负责。

## 验证范围

在源码目录执行 node --test test/DEV-03/offline.test.mjs。测试使用临时数据、合成的项目文件和显式回调，覆盖启停、升级、哈希、跨进程回执、参数、依赖、过期与撤销、在途结果、超时、并发、异常和三种规则判定。未启动外部服务、第三方插件、脚本或真实 execpolicy。
