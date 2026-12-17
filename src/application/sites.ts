import {siteFlags} from '../config/site-access.js';
import {dataRoot} from '../config/paths.js';
import {vaultStamp} from '../config/windows.js';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {rehearsal} from '../core/variant.js';
import {config,fail,root,state} from '../policy.js';
import {continuityDefaults,effectiveContinuity} from '../config/runtime.js';
import {editing,removing,changeSite,registration,registerSite,registryHash,syncRegisteredSites,magpieSetting,setMagpie} from '../config/registered.js';
import {magpieInfo} from './magpie-start.js';
import {budgetSchema,readBudgetAt,siteSchema,sharedPool,type Budget} from '../config/budget.js';
import {siteCapacity} from '../orchestration/scheduler.js';
import {displayedUsage} from '../transport/accounting.js';
import {stageFile} from '../storage/crypto.js';
import {once,transaction} from '../storage/database.js';

const provider=z.string().regex(/^[a-z][a-z0-9_-]{1,30}$/);
const request=z.discriminatedUnion('op',[
 z.strictObject({op:z.literal('list')}),
 registration,editing,removing,magpieSetting,
 z.strictObject({op:z.literal('save'),provider,expected_hash:z.string().regex(/^[0-9a-f]{64}$/),operation_id:z.uuid(),
  policy:siteSchema.nullable()})
]);
const digest=(b:Budget)=>createHash('sha256').update(JSON.stringify(b)).digest('hex');
function read(){
 const budget=readBudgetAt(state);
 if(!budget)fail('请先修复本机 scheduler.json，原文件已保留');
 return {budget,hash:digest(budget)}
}

// Resolve paths only for the local workbench. A marketplace install has
// vault.ps1 next to the server, but no copy of the outer management script.
export function siteCommands(folder:string,hasFile=existsSync){
 const paths=path.win32.isAbsolute(folder)&&!path.posix.isAbsolute(folder)?path.win32:path;
 const manager=paths.resolve(folder,'..','..','manage.ps1');
 const useManager=paths.basename(paths.dirname(folder))==='plugins'&&hasFile(manager);
 const quote=(s:string)=>"'"+s.replaceAll("'","''")+"'";
 const setKey=useManager?'& '+quote(manager)+' -Action SetKey -Name ':
   '& '+quote(paths.join(folder,'vault.ps1'))+' -Action set -Name ';
 return {setKey,client:'node '+quote(paths.join(folder,'client.mjs'))};
}

// Only a local workbench action. No worker tool can add an endpoint or
// write policy. This route never takes credential values or requests a model.
export function localSites(input:unknown){
 if(rehearsal)fail('本地演练不配置模型站点');
 const q=request.parse(input);
 if(q.op==='magpie'||q.op==='register'||q.op==='edit'||q.op==='remove'){
  const result=q.op==='magpie'?setMagpie(q):q.op==='register'?registerSite(q):changeSite(q);
  const p=config.providers[q.provider];
  const magpie=p&&magpieInfo(q.provider,p,readBudgetAt(state)?.sites?.[q.provider]?.paused);
  return {...result,commands:siteCommands(root),...(magpie?{magpie,registry_hash:registryHash()}:{})};
 }
 syncRegisteredSites();
 if(q.op==='list'){
  const registry_hash=registryHash(),{budget,hash}=read(),slots=siteCapacity(budget);
  const sites=Object.entries(config.providers).map(([id,p])=>({
   provider:id,backend:p.backend,...siteFlags(p),credential_name:p.secret,credential_available:p.auth_mode!=='none'&&process.platform==='win32'?!!vaultStamp(p.secret):null,model:p.model,site:new URL(p.baseURL).host,policy:budget.sites?.[id]??null,
   ...(p.registered?{baseURL:p.baseURL,manual_model:p.manual_model}:{}),
   magpie:magpieInfo(id,p,budget.sites?.[id]?.paused),
   continuity_defaults:continuityDefaults(id,p.relay_default,p.upstream_gateway),
   effective_continuity:effectiveContinuity(id,p.relay_default,budget.sites?.[id]?.continuity,undefined,p.upstream_gateway),
   pool:sharedPool(id,budget)?'shared':'independent',
   ...slots[id],legacy_limit:budget.byProvider?.[id],rolling:displayedUsage(id)
  }));
  return {hash,registry_hash,sites,commands:siteCommands(root),inbox:path.join(dataRoot,'inbox')};
 }
 if(!Object.hasOwn(config.providers,q.provider))fail('站点不存在');
 return transaction(s=>once(s,'desk:site',q.operation_id,q,()=>{
  const {budget,hash}=read();
  if(hash!==q.expected_hash)fail('站点设置已变更，请重新打开核对');
  const sites={...budget.sites};
  if(q.policy===null)delete sites[q.provider];
  else sites[q.provider]=q.policy;
  const next=budgetSchema.parse({...budget,sites});
  if(!Object.keys(sites).length)delete next.sites;
  const body=JSON.stringify(next,null,2)+'\n';
  if(Buffer.byteLength(body)>16384)fail('站点配置超过 16 KiB，原配置未变更');
  const pending=stageFile(path.join(state,'scheduler.json'),body);
  try{
   if(read().hash!==hash)fail('保存前配置发生变化，请重新核对');
   pending.publish();
  }finally{pending.discard()}
  return {ok:true,provider:q.provider,operation_id:q.operation_id,hash:digest(next),policy:next.sites?.[q.provider]??null};
 }));
}
