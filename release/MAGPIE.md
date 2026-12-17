# Magpie 兼容说明和开源许可

想在打开 Relay 时自动启动本机 Magpie，请看[网关联动设置](LOCAL-GATEWAY.md)。本页介绍独立的轮次适配器，默认关闭。宿主可以向已授权的运行时传入 Magpie Turn Guard 0.2.2 的连接、版本、启用标记、线程编号、世代和退出信号。无需安装插件即可使用已有的原生连接。适配器不启动第三方进程，不接管登录、选站、账号、签到和历史重写。

宿主负责将原生通知与发起操作时的线程和世代绑定，在通知参数中提供 `threadId` 和 `generation`。缺少对应标记的通知会被忽略。授权运行时在操作前选择一个引擎。收到受理回执、同轮压缩项及成功轮次后，仍需通过历史及工具关联核验。中途超时或断开时该绑定停用，由协调器保留现场。同一检查点不会自动再发一次请求。已安装的普通插件还需要宿主提供上述连接，当前验证范围为合成协议测试。

第三方适配器的参考值不能用来推断当前账户限额。实际账户上限仅采信结构化站方错误中的明确数值。用户轮次与模型轮次分开保存。进程内缓存按渠道、模型、助手、配置版本和计量单位隔离，最多 1024 项，有效期一小时。模型限额在有效期内优先采用较低值，过期后可以提高。缓存不保存账号、凭据或原始消息。进程退出后内存缓存清空。

## 轮次反馈解析与缓存

依据 [magpie-plugin-xingchi 0.12.10 的固定提交](https://github.com/kaipol/magpie-plugin-xingchi/blob/acc255bcb2ea701ae2dc2f67d5d44eb6634938ae/turn-limits.mjs) 改编。保留明确数字解析、有效期和保守选值。只接受传输层提供的错误，舍弃有歧义的数值和仅报告被拒轮数的反馈。

MIT License

Copyright (c) 2026 postdare

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## 原生压缩协调

参考 [Magpie Turn Guard 0.2.2 的固定提交](https://github.com/cduyzh/magpie-turn-guard/blob/f09c5e9c2337e2c6805c3c13b39d96e2f024a182/scripts/codex-bridge.mjs) 的异步确认、世代、超时和取消机制，使用本项目的 App Server 连接和历史核验接口。

MIT License

Copyright (c) 2026 cduyzh

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
