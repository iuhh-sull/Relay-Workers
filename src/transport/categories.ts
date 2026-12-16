export const labels={
 billing:'计费服务暂不可用',group:'分组余额不足',quota:'供应商额度已耗尽',
 upstream:'站点没有可用的上游账户或渠道',capacity:'模型容量不足',site:'站点服务暂不可用',
 concurrency:'并发限制',rate:'请求频率限制',client:'客户端限制',model:'模型不可用',
 auth:'认证或权限错误',config:'请求配置错误',length:'达到输出或上下文上限',
 interrupted:'本轮已取消或被插话中止',filtered:'内容策略中止',stream:'响应中断',
 network:'连接站点失败',unknown:'未识别的接口错误'
};
export type Category=keyof typeof labels;

// Only these labels may reach a shared cooldown or a waiting notice.
export function knownCategory(value:unknown):Category|undefined{
 return typeof value==='string'&&Object.hasOwn(labels,value)?value as Category:undefined;
}
