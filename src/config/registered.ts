import {createHash} from 'node:crypto';
import {z} from 'zod';
import {rehearsal} from '../core/variant.js';
import {config,checkText,fail,profileIssue,type Provider} from '../task-policy.js';
import {once,store,transaction,type Store} from '../storage/database.js';
import {legacyBinding,legacySite} from './legacy-sites.js';
import {siteFlags} from './site-access.js';
import {endpointFor,slotName} from './endpoint.js';
import {modelSchema} from './fields.js';

const key='registered-sites:v1';
const entry=z.strictObject({
 provider:z.string().trim().regex(/^[a-z][a-z0-9_-]{1,30}$/),
 baseURL:z.string().min(1).max(1024),model:modelSchema,
 endpoint_scope:z.enum(['public','loopback']).default('public'),auth_mode:z.enum(['vault','none']).default('vault'),
 upstream_gateway:z.boolean().default(false),strict_destination:z.boolean().default(false),
 magpie_autostart:z.boolean().optional(),
 manual_model:z.boolean().default(false),continuity:z.strictObject({enabled:z.boolean()}).optional()
});
const record=entry.extend({dedicated:z.boolean().optional()});
type Entry=z.infer<typeof record>;
const stamp={expected_hash:z.string().regex(/^[0-9a-f]{64}$/),operation_id:z.uuid()};
const confirmedLocal={...stamp,confirmed_local:z.literal(true).optional()};
export const editing=entry.extend({...confirmedLocal,op:z.literal('edit')});
export const removing=z.strictObject({...stamp,op:z.literal('remove'),provider:entry.shape.provider});
const retiredKey=(provider:string)=>'registered-sites:retired:'+slotName(provider);
const retired=(s:Store,id:string)=>!!s.db.prepare('SELECT 1 FROM meta WHERE key=?').get(retiredKey(id));
const alternate=(id:string,url:string)=>slotName(id)+'_'+createHash('sha256').update(id+'\0'+url).digest('hex').slice(0,16).toUpperCase();
export const registration=entry.extend({
 ...confirmedLocal,op:z.literal('register')
});

function checked(input:Entry,providers:Record<string,Provider>){
 const id=checkText(input.provider),model=checkText(input.model);
 if(legacySite(id)||['auto','other'].includes(id)||id in providers)
  fail('站点编号已被占用，请选择新的编号');
 if(/^sk-/i.test(model)||/^sk-/i.test(id))fail('请填写站点编号和模型名称，勿输入密钥');
 const baseURL=endpointFor(input.baseURL,input.endpoint_scope);
 if(input.endpoint_scope==='public'){
  if(input.magpie_autostart!==undefined)fail('仅本机回环站点可配置 Magpie 联动');
  checkText(baseURL);
  if(input.auth_mode!=='vault')fail('公开站点必须使用本机凭据库');
 }
 const slot=input.auth_mode==='none'?alternate(id,'placeholder:'+baseURL):
  input.dedicated?alternate(id,baseURL):slotName(id);
 if(legacyBinding(baseURL))fail('内置站点不能重复登记');
 for(const p of Object.values(providers)){
  if(p.secret===slot||p.secret===slotName(id)||p.secret.startsWith(slotName(id)+"_"))fail('站点编号对应的凭据名称已被占用，请更换编号');
  if(new URL(p.baseURL).href.replace(/\/+$/,'')===new URL(baseURL).href.replace(/\/+$/,''))fail('此 API 地址已登记，可在派单时选择不同模型');
 }
 return {baseURL,model,backend:'codex' as const,secret:slot,registered:true as const,...siteFlags(input),manual_model:input.manual_model,relay_default:input.continuity?.enabled,magpie_autostart:input.magpie_autostart};
}

// The built-in and hand-configured profiles are read-only here. This local
// registry permits local edits only when no task depends on the binding.
function read(s:Store){
 const row=s.db.prepare('SELECT value FROM meta WHERE key=?').get(key);
 const entries=row?z.array(record).parse(s.vault.open(key,row.value)):[];
 const providers=Object.fromEntries(Object.entries(config.providers).filter(([,p])=>!p.registered));
 for(const item of entries){
  // Earlier builds may already have re-registered a retired slot. Never
  // expose its original credential to a new binding, even on first load.
  if(!item.dedicated&&retired(s,item.provider))item.dedicated=true;
  providers[item.provider]=checked(item,providers);
 }
 const hash=createHash('sha256').update(JSON.stringify(providers)).digest('hex');
 return {entries,providers,hash};
}
let cached:string|undefined;
export function syncRegisteredSites(){
 if(rehearsal)return;
 const s=store();
 const tag=s.db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value;
 if(tag===cached)return;
 const {providers}=read(s);
 for(const [id,p] of Object.entries(config.providers)){
  if(p.registered&&!Object.hasOwn(providers,id))delete config.providers[id];
 }
 Object.assign(config.providers,providers);
 cached=typeof tag==='string'?tag:undefined;
}

export function registryHash(){
 syncRegisteredSites();
 return read(store()).hash;
}

export function registerSite(input:z.input<typeof registration>){
 const q=registration.parse(input);
 if(profileIssue)fail(profileIssue);
 if(rehearsal)fail('本地演练不配置模型站点');
 if(q.endpoint_scope==='loopback'&&!q.confirmed_local)fail('请本人确认该地址为本机回环服务');
 const result=transaction(s=>once(s,'desk:register-site',q.operation_id,q,()=>{
  const {entries,providers,hash}=read(s);
  if(q.expected_hash!==hash)fail('站点列表已变更，请重新打开核对');
  const dedicated=retired(s,q.provider);
  const p=checked({...q,dedicated},providers);
  entries.push({provider:q.provider,baseURL:p.baseURL,model:p.model,...siteFlags(p),manual_model:q.manual_model,continuity:q.continuity,dedicated,magpie_autostart:p.magpie_autostart});
  s.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run(key,s.vault.seal(key,entries));
  return {ok:true,operation_id:q.operation_id,provider:q.provider,baseURL:p.baseURL,model:p.model,
   ...siteFlags(p),manual_model:p.manual_model,credential_name:p.secret};
 }));
 syncRegisteredSites();
 return result;
}

// Keep the original slot private to its old URL. Rebinding and re-registration
// use an address-specific name, even if the old vault file still exists.
export function changeSite(input:z.input<typeof editing>|z.input<typeof removing>){
 const q=input.op==='remove'?removing.parse(input):editing.parse(input);
 if(profileIssue)fail(profileIssue);
 if(rehearsal)fail('当前模式不允许编辑站点');
 if(q.op==='edit'&&q.endpoint_scope==='loopback'&&!q.confirmed_local)fail('请本人确认该地址为本机回环服务');
 const id=q.provider;
 const result=transaction(s=>once(s,'desk:register-site',q.operation_id,q,()=>{
  const {entries,providers,hash}=read(s);
  if(hash!==q.expected_hash)fail('站点列表已变更，请重新打开核对');
  const pos=entries.findIndex(item=>item.provider===id);
  if(pos<0||!Object.hasOwn(providers,id)||!providers[id].registered)fail('只能修改工作台登记的站点');
  for(const row of s.db.prepare("SELECT id,body,write_event FROM tasks WHERE phase NOT IN ('cancelled','failed','closed','completed')").iterate()){
   const r=s.vault.open<{provider:string,job:{approved_providers:string[]}}>('task:'+row.id+':'+row.write_event,row.body);
   if(r.provider===id||r.job?.approved_providers?.includes(id))fail('仍有活动或待确认任务绑定此站，请先完成或取消这些任务');
  }
  const prior=entries[pos];
  let next;
  if(q.op==='remove'){
   entries.splice(pos,1);
   s.db.prepare('INSERT OR REPLACE INTO meta VALUES(?,?)').run(retiredKey(id),'1');
  }else{
   delete providers[id];
   const dedicated=prior.dedicated||q.auth_mode!==prior.auth_mode||endpointFor(q.baseURL,q.endpoint_scope)!==prior.baseURL;
   next=checked({...q,dedicated},providers);
   const magpie_autostart=q.magpie_autostart??(next.baseURL===prior.baseURL?prior.magpie_autostart:undefined);
   entries[pos]={provider:id,baseURL:next.baseURL,model:next.model,...siteFlags(next),manual_model:q.manual_model,continuity:q.continuity??prior.continuity,dedicated,magpie_autostart};
  }
  s.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run(key,s.vault.seal(key,entries));
  return {ok:true,operation_id:q.operation_id,provider:id,credential_name:next?.secret,baseURL:next?.baseURL,model:next?.model,...(next?siteFlags(next):{}),manual_model:next?.manual_model};
 }));
 syncRegisteredSites();
 return result;
}

// Changing only the launcher does not rebind a site or affect pending tasks.
export const magpieSetting=z.strictObject({...stamp,provider:entry.shape.provider,enabled:z.boolean(),op:z.literal('magpie')});
export function setMagpie(input:z.input<typeof magpieSetting>){
 const q=magpieSetting.parse(input);
 if(rehearsal||profileIssue)fail('当前模式无法修改 Magpie 联动');
 const result=transaction(s=>once(s,'desk:register-site',q.operation_id,q,()=>{
  const {entries,hash}=read(s);
  if(hash!==q.expected_hash)fail('站点列表已变更，请重新打开核对');
  const entry=entries.find(item=>item.provider===q.provider);
  if(!entry||entry.endpoint_scope!=='loopback')fail('仅本机回环站点可配置 Magpie 联动');
  entry.magpie_autostart=q.enabled;
  s.db.prepare('UPDATE meta SET value=? WHERE key=?').run(s.vault.seal(key,entries),key);
  return {ok:true,operation_id:q.operation_id,provider:q.provider,enabled:q.enabled};
 }));
 syncRegisteredSites();
 return result;
}
