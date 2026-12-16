import {createHash} from 'node:crypto';
import {z} from 'zod';
import {base,change,current,records} from '../config/records.js';
import {safeData} from '../config/catalog.js';
import {checkPermission,scopeSchema,type Scope} from '../permissions/index.js';
import {fail} from '../task-policy.js';
import {loaded} from './receipts.js';

const name=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,95}$/);
const list=z.array(z.string().trim().min(1).max(512)).max(100).default([]);
const manifest=z.strictObject({
 id:name,kind:z.enum(['skill','mcp','plugin','rules','hook']),
 version:z.string().regex(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/),source:z.string().min(1).max(512),
 sha256:z.string().regex(/^[a-f0-9]{64}$/),description:z.string().max(2000),
 dependencies:list,files:list,scripts:list,permissions:list,environment:list,tools:list,
 network:list,paths:list,components:list,timeoutMs:z.int().positive().optional(),concurrency:z.int().positive().optional()
});
export type Manifest=z.infer<typeof manifest>;
export type Entry={manifest:Manifest,digest:string,enabled:boolean,generation?:number};
const input=z.strictObject({...base,id:name.optional(),manifest:manifest.optional(),version:z.int().positive().optional(),
 op:z.enum(['list','inspect','history','preview','stage','enable','disable','rollback']).default('list')});
function digest(m:Manifest){return createHash('sha256').update(JSON.stringify(m)).digest('hex')}
export function defineManifest(value:unknown){
 const m=manifest.parse(value);
 safeData(m);
 return {manifest:m,digest:digest(m)};
}
export function read(assistant:string,version?:number){return current<Entry[]>('extensions',assistant,[],version)}
function describe(e:Entry,assistant?:string){
 const m=e.manifest;
 const receipt=assistant&&e.enabled?loaded(assistant,m.id,e.generation??0,e.digest):undefined;
 const notes=m.files.length===1&&/\.md$/i.test(m.files[0]);
 return {...e,skillType:m.kind==='skill'?(m.scripts.length?'可执行':m.files.length&&!notes?'资料':'说明'):undefined,
  loaded:!!receipt,receipt,reason:receipt?undefined:e.enabled?'本进程没有当前版本和授权的加载回执':'扩展未启用'};
}
function service(request:unknown,local:boolean){
 const v=input.parse(request),{assistant_id,op,manifest:m}=v;
 if(m)safeData(m);
 if(m&&v.id&&m.id!==v.id)fail('扩展编号不匹配');
 const id=m?.id??v.id;
 if(op==='history'){
  if(!id)fail('缺少扩展编号');
  const history=records<Entry[]>('extensions',assistant_id);
  return {assistant_id,version:history[0]?.version??0,id,history:history.flatMap(row=>{
   const e=row.data.find(entry=>entry.manifest.id===id);
   if(!e||e.generation!==row.version)return [];
   return [{version:row.version,at:row.at,op:row.op,digest:e.digest,manifest:e.manifest,enabled:e.enabled}];
  }),limited:history.length===100};
 }
 if(['list','inspect','preview'].includes(op)){
  const {data,version}=read(assistant_id),old=data.find(e=>e.manifest.id===id);
  if(op==='list')return {assistant_id,version,items:data.map(e=>describe(e,assistant_id))};
  if(op==='inspect')return {assistant_id,version,item:describe(old??fail('未登记此扩展'),assistant_id)};
  if(!m)fail('缺少扩展清单');
  const added=(key:'permissions'|'scripts'|'network'|'tools'|'paths'|'dependencies'|'files'|'environment'|'components')=>m[key].filter(x=>!old?.manifest[key].includes(x));
  return {assistant_id,version,previous:old?.manifest.version,next:m.version,digest:digest(m),
   changes:{permissions:added('permissions'),scripts:added('scripts'),network:added('network'),
    tools:added('tools'),paths:added('paths'),dependencies:added('dependencies'),
    files:added('files'),components:added('components'),environment:added('environment'),
    limits:{previous:{timeoutMs:old?.manifest.timeoutMs,concurrency:old?.manifest.concurrency},
     next:{timeoutMs:m.timeoutMs,concurrency:m.concurrency}},
    sourceChanged:old?.manifest.source!==m.source,artifactChanged:old?.manifest.sha256!==m.sha256},
   requiresApproval:old?.digest!==digest(m),loaded:false};
 }
 if(!local)fail('登记和启停扩展需在本机确认');
 return change<Entry[],{assistant_id:string,version:number,item:ReturnType<typeof describe>}>('extensions',v,[],true,prior=>{
  const data=prior.data;
  let entry=data.find(e=>e.manifest.id===id);
  if(op==='stage'){
   if(!m)fail('缺少固定版本清单');
   if(entry&&entry.manifest.version===m.version&&entry.digest!==digest(m))fail('同一版本的清单已变化');
   entry={manifest:m,digest:digest(m),enabled:false};
  }else if(op==='rollback'){
   if(!v.version)fail('缺少历史版本');
   const old=read(assistant_id,v.version).data.find(e=>e.manifest.id===id);
   if(!old)fail('历史版本未登记此扩展');
   if(m&&digest(m)!==old.digest)fail('历史版本与预览清单不符');
   entry={...old,enabled:false};
  }else{
   if(!entry)fail('请先登记扩展');
   entry.enabled=op==='enable';
  }
  entry.generation=prior.version+1;
  data.splice(0,data.length,...data.filter(e=>e.manifest.id!==id),entry);
  return {data,result:{assistant_id,version:prior.version+1,item:describe(entry)}};
 });
}
export const extensionAction=(request:unknown)=>service(request,false);
export const localExtensionAction=(request:unknown)=>service(request,true);

// A trusted adapter supplies a freshly measured manifest, dependencies and scope.
// No shell, executable loading or remote registration is exposed by this module.
export function invokeExtension<T>(assistant:string,measured:Manifest,dependencies:string[],scope:Scope,invoke:()=>T):T{
 const m=manifest.parse(measured),actual=scopeSchema.parse(scope);
 const entry=read(assistant).data.find(e=>e.manifest.id===m.id);
 if(!entry?.enabled||entry.digest!==digest(m))fail('扩展已禁用或版本不一致');
 if(m.dependencies.some(d=>!dependencies.includes(d)))fail('缺少扩展依赖');
 if(actual.tool!==m.id||actual.digest!==entry.digest||!m.permissions.includes(actual.operation))
  fail('工具身份或操作未包含在核准清单中');
 if(!checkPermission(assistant,actual).allowed)fail('缺少有效授权');
 return invoke();
}

export {input as extensionInput};
