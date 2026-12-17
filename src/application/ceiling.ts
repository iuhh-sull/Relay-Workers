import {z} from 'zod';
import {store} from '../storage/database.js';
import {inboxBundles} from '../permissions/workspaces.js';
import {pinBundles} from '../permissions/auto-start.js';
import {assistantId,change,current} from '../config/records.js';
import {config,fail} from '../task-policy.js';
import {assistantCeiling,policy,type Ceiling} from '../permissions/assistant.js';
const input=z.discriminatedUnion('op',[
 z.strictObject({op:z.literal('get'),assistant_id:assistantId}),
 z.strictObject({op:z.literal('save'),assistant_id:assistantId,policy:policy.nullable(),
   expectedVersion:z.int().nonnegative(),operationId:z.uuid()})
]);

export function localAssistantCeiling(request:unknown){
 const q=input.parse(request),id=q.assistant_id;
 if(id!=='default'&&!current('config',id,{}).version)fail('未找到助手');
 if(q.op==='get')return {assistant_id:id,...assistantCeiling(id),bundles:inboxBundles(),
  sites:Object.entries(config.providers).map(([id,p])=>({id,site:new URL(p.baseURL).host,backend:p.backend,upstream_gateway:p.upstream_gateway,strict_destination:p.strict_destination}))};
 return change<Ceiling|null,{assistant_id:string,version:number,policy:Ceiling|null}>('task_limits',q,null,true,prior=>{
  const ids=q.policy?.providers;
  if(q.policy?.auto_start_bundles&&new Set(q.policy.auto_start_bundles).size!==q.policy.auto_start_bundles.length)
   fail('自动开始的项目包名称重复，请重新选择');
  const available=new Set(inboxBundles());
  if(q.policy?.auto_start_bundles?.some(name=>!available.has(name)))
   fail('自动开始只能使用当前已登记的项目包，请刷新后重新选择');
  if(q.policy?.auto_start_bundles?.length&&(!ids?.length||q.policy.auto_start_bundles.length>100))
   fail('启用自动开始时，请同时指定允许的站点');
  if(ids&&(new Set(ids).size!==ids.length||ids.some(p=>!Object.hasOwn(config.providers,p))))fail('请核对允许的站点列表');
  if(q.policy?.default_fallback&&(!ids||ids.length<2||ids.length>8||ids.some(id=>{
   const p=config.providers[id];
   return p.backend!=='codex'||p.strict_destination||p.upstream_gateway;
  })))fail('开启自动切站默认值时，请勾选 2 至 8 个未开启严格去向的直连交互站点');
  pinBundles(store(),id,prior.version+1,q.policy);
  return {data:q.policy,result:{assistant_id:id,version:prior.version+1,policy:q.policy}};
 });
}
