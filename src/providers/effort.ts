import {fail} from '../policy.js';

const cli=new Set(['none','minimal','low','medium','high','xhigh','max','ultra','persistent']);
export const validEffort=(v:unknown):v is string=>typeof v==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(v)&&!/^sk-/i.test(v);
export function declaredEfforts(model:any):string[]{
 const levels=model?.supported_reasoning_levels??model?.supported_reasoning_efforts??model?.reasoning_efforts;
 if(!Array.isArray(levels))return [];
 return [...new Set(levels.map(x=>x?.effort??x).filter(validEffort))]
}
// The native CLI may implement Persistent independently of the wire-level effort.
// Retain both observations. No SDK or other CLI setting inherits this exception.
export const nativePersistent=(configured:unknown,wire:unknown)=>configured==='persistent'&&wire==='disabled';
// 0.177.4 encodes native Ultra with xhigh on the wire. Require the CLI's
// turn metadata and model to agree. Never reinterpret an ordinary xhigh.
export function nativeUltra(configured:unknown,body:any){
 if(configured!=='ultra'||body?.reasoning?.effort!=='xhigh'||typeof body.model!=='string')return false;
 const raw=body.client_metadata?.['x-codex-turn-metadata'];
 if(typeof raw!=='string'||raw.length>16384)return false;
 try{
  const meta=JSON.parse(raw);
  return meta?.model===body.model&&meta?.reasoning_effort==='ultra';
 }catch{return false}
}
export function cliEffortNotice(effort?:string){
 return effort==='ultra'?'官方 CLI 0.177.4 的 Ultra 模式会在轮次元数据中记录 ultra，并发送 xhigh。两项将分别核对。':
  effort==='persistent'?'官方 CLI 的 Persistent 模式可能发送 disabled。是否启用上游推理需查看站点回执。':'';
}
export function checkEffort(configured:string|undefined,actual:unknown,declared:string[]=[],auxiliary=false,body?:unknown){
 if(nativePersistent(configured,actual)||auxiliary&&actual==='disabled')return;
 if(configured!==undefined&&actual!==configured&&!(actual==='xhigh'&&nativeUltra(configured,body)))
  fail('推理强度不符合确认范围，已阻止静默降级');
 if(actual===undefined||actual===null)return;
 if(!validEffort(actual)||!(declared.length?declared.includes(actual):cli.has(actual)))fail('模型未声明支持该推理强度')
}
export const modelLevels=new WeakMap<object,Map<string,string[]>>();

// The SDK's experimental persistent mode is a protocol tuple, not a CLI level.
export function checkSdkReasoning(payload:any){
 const effort=payload.reasoning?.effort;
 const persistent=payload.reasoning?.experimental?.persistent;
 if(persistent!==undefined){
  if(persistent?.deadline!=='24h'||effort!=null||!Array.isArray(payload.tools)||!payload.tools.some((t:any)=>t?.type==='clock'))
   fail('SDK 持续推理要求 24h deadline、clock 工具且不指定 effort')
 }
 if(effort!=null&&(!cli.has(effort)||effort==='persistent'||effort==='ultra'))
  fail('SDK 不支持该 effort，请核对实验持续推理配置')
}
export function checkReportedEffort(payload:any,response:any,strict=false,warn?:(message:string)=>void){
 const requested=payload.reasoning?.effort,reported=response.reasoning?.effort;
 const conflict=requested!=null&&reported!=null&&requested!==reported;
 if(conflict){
  warn?.('上游报告的推理强度与发送值不一致'+(strict?'，严格模式停止交付':'，已保留完整答复，请核对用量'));
  if(strict)fail('上游推理强度冲突，未交给客户端');
 }
 return conflict;
}
