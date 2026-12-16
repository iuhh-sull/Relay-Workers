// This copy is for the human confirmation surfaces only, never model input.
export type GatewayFlags={
 endpoint_scope?:'public'|'loopback';upstream_gateway?:boolean;strict_destination?:boolean
}
export function destinationNotice(flags:GatewayFlags,hasFiles:boolean){
 const local=flags.endpoint_scope==='loopback'
 if(flags.strict_destination&&hasFiles)return {strong:true,text:flags.upstream_gateway?
  '当前已开启严格去向核对。提交本地副本前，请确认该模型在上游网关中已绑定到允许接收此材料的固定路由分组。':
  '当前已开启严格去向核对。请确认所选站点是允许接收本次副本的固定去向。'}
 if(flags.upstream_gateway)return {strong:false,text:'去向 · 经'+(local?'本机':'公开')+'聚合网关转发，模型路由、故障转移与计费由上游网关管理。'}
 if(local)return {strong:false,text:'去向 · 本机回环服务。请核对服务是否会继续转发请求。'}
}
