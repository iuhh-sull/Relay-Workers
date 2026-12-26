import {Ajv} from 'ajv';
import source from './codex-0.177.4.json' with {type:'json'};
import {isDeepStrictEqual} from 'node:util';
import {descriptions} from './descriptions.js';
import {checkText} from '../permissions/material.js';
import {fail} from '../core/errors.js';
import {effortSchema,modelSchema} from './fields.js';
import type {Values} from './snapshot.js';

const spec:any=source;
const cliDefaults:Values={allow_login_shell:true,background_terminal_max_timeout:300000,
 check_for_update_on_startup:true,cli_auth_credentials_store:'file',feedback:{enabled:true},
 mcp_optional_startup_grace_ms:1000,mcp_oauth_credentials_store:'auto',thread_unload_delay_secs:60};
const relayDefaults:Values={model:'已授权渠道默认模型',model_reasoning_effort:'按渠道，缺省由客户端选择',
 web_search:'默认 disabled，批准的检索任务 live',hooks:'关闭',plugins:'关闭',skills:'跳过宿主技能发现',
 mcp_servers:'按任务授权装配 box',model_provider:'relay',model_providers:'仅指定的隔离代理',
 analytics:{enabled:false},feedback:{enabled:false},sandbox_mode:'默认 read-only，原生命令在外层隔离容器内用 danger-full-access',approval_policy:'默认 on-request，原生命令由 Relay 检查权限，CLI 用 never',
 allow_login_shell:'原生命令关闭登录 Shell',shell_environment_policy:'原生命令使用本次任务的固定隔离入口',
 history:{persistence:'none'},project_doc_max_bytes:0,check_for_update_on_startup:false,
 agents:'默认关闭，使用 compute.agents 设置数量、深度和并发',
 features:'允许直接执行时开启 Shell 和统一执行，按任务启用多助手，关闭应用、插件、钩子、目标、图像生成与记忆',
 memories:'关闭',goals:'关闭',apps:'关闭'};
import {runtimeKeys,cliOptionKeys,cliSettings} from './runtime.js';
export {runtimeKeys};
const sensitive=/(?:login|auth|store|_dir|approval|apps|agents|memory|memories|shell|web_search|_file|hooks|sandbox|permissions|plugins|skills|marketplaces|projects|provider|_url|^mcp_|^notify|^tools|^features|_use$|_home$|otel|analytics|instructions|profiles?|windows|cloud|browser|desktop)/;
export const cliVersion='0.177.4';
function shape(p:any){
 const ref=p.$ref??p.allOf?.[0]?.$ref;
 const t=ref?spec.definitions[ref.split('/').at(-1)]:p;
 const variants=t.oneOf??t.anyOf??[t];
 const type=[...new Set(variants.map((v:any)=>v.type??'组合类型'))].join('|');
 return {type,legal:variants.map((v:any)=>v.enum??{
  type:v.type,format:v.format,minimum:v.minimum,maximum:v.maximum,minLength:v.minLength,
  rule:ref??'按固定规范验证'
 })};
}
export type CatalogFilter={detail?:'summary'|'full',only_active?:boolean,query?:string,offset?:number,limit?:number};
export function catalog(filter?:CatalogFilter){
 const all=Object.keys(spec.properties).map(name=>{
  const field=spec.properties[name],active=runtimeKeys.includes(name);
  const locked=!active&&Object.hasOwn(relayDefaults,name);
  const cliOnly=cliOptionKeys.includes(name);
  const channel=name==='agents'?'在工作区或任务资源中设置，启动时应用':cliOnly?'隔离 CLI 启动参数，需核对客户端支持':active?'依赖该站模型目录，尚无上游报告':locked?'按沙箱启动策略固定':'当前运行适配器不装配此项';
  return {name,description:descriptions[name],...shape(field),
   cliDefault:cliDefaults[name]??(Object.hasOwn(field,'default')?field.default:'规范未列出，需由客户端判定'),
   relayDefault:relayDefaults[name]??'未覆盖',cliVersion,
   runtime:cliOnly?'Codex CLI':active?'Codex CLI 与 SDK 分别校验':name==='windows'?'Windows CLI':'Codex CLI',
   channels:{interactive:channel},inheritance:'系统、模板、本机、项目、助手、任务、确认会话',
   risk:sensitive.test(name)?'高':active?'中':'常规',hotUpdate:false,
   restart:active?'下次新任务':locked?'由沙箱启动参数决定':'未接入运行时',available:active,
   evidence:active?'待任务快照和真实请求核对':locked?'见 sandbox/client.py 的 arguments，未在线核验':'仅通过配置规范检查，尚无加载回执'};
 });
 const detail=filter?.detail??'full';
 const q=filter?.query?.trim().toLowerCase();
 let matched=all;
 if(filter?.only_active)matched=matched.filter(item=>item.available);
 if(q)matched=matched.filter(item=>item.name.toLowerCase().includes(q)||(item.description??'').toLowerCase().includes(q));
 const offset=filter?.offset??0;
 const page=filter?.limit!==undefined?matched.slice(offset,offset+filter.limit):matched.slice(offset);
 const has_more=offset+page.length<matched.length;
 const items=detail==='summary'?page.map(({name,type,risk,available,relayDefault})=>({name,type,risk,available,relayDefault})):page;
 return {cliVersion,count:all.length,
  ...(filter?{matched_count:matched.length,detail,...(offset||filter.limit!==undefined?{offset,has_more,...(has_more?{next_offset:offset+page.length}:{})}:{})}:{}),
  items,source:'openai/codex rust-v0.177.4 codex-rs/core/config.schema.json'};
}
function compile(){
 const ajv=new Ajv({strict:false,ownProperties:true});
 for(const bits of [8,16,32,64]){
  ajv.addFormat('uint'+bits,{type:'number',validate:n=>Number.isSafeInteger(n)&&n>=0&&n<2**bits});
  ajv.addFormat('int'+bits,{type:'number',validate:n=>Number.isSafeInteger(n)&&n>=-(2**(bits-1))&&n<2**(bits-1)});
 }
 ajv.addFormat('uint',{type:'number',validate:n=>Number.isSafeInteger(n)&&n>=0});
 ajv.addFormat('double',{type:'number',validate:Number.isFinite});
 return ajv.compile(spec);
}
let validate:ReturnType<typeof compile>|undefined;
const secretName=/^(?:__proto__|prototype|constructor|authorization|cookie|password|passwd|.*_?secret|.*_?api[_-]?key|.*_?token|private[_-]?key|env|http_headers)$/i;
export function safeData(v:unknown,depth=0){
 if(depth>24)fail('配置嵌套过深');
 if(typeof v==='string'){checkText(v);if(v.includes('\0'))fail('配置包含非法字符')}
 else if(typeof v==='number'&&(!Number.isFinite(v)||(Number.isInteger(v)&&!Number.isSafeInteger(v))))fail('数值超出可表示范围');
 else if(v&&typeof v==='object')for(const [k,x] of Object.entries(v)){
  if(secretName.test(k))fail('请移除认证字段、环境变量或保留名称');
  checkText(k);safeData(x,depth+1);
 }
}
export function validated(values:Values){
 safeData(values);
 if(JSON.stringify(values).length>128000)fail('配置过大');
 for(const name of Object.keys(values))if(!Object.hasOwn(spec.properties,name))fail('未知配置项，请检查固定版目录');
 validate??=compile();
 const present=Object.fromEntries(Object.entries(values).filter(([,v])=>v!==null));
 if(!validate(present))fail('配置不符合 Codex '+cliVersion+' 规范，检查 '+String(validate.errors?.[0]?.instancePath.split('/')[1]||'顶层字段'));
 cliSettings(present);
 if(present.model!==undefined)modelSchema.parse(present.model);
 for(const key of ['model_reasoning_effort','plan_mode_reasoning_effort'])if(present[key]!==undefined)effortSchema.parse(present[key]);
 return values;
}
function dependencies(schema:any,property:string){
 const refs=new Map<string,unknown>();
 function visit(value:any){
  if(!value||typeof value!=='object')return;
  if(typeof value.$ref==='string'&&!refs.has(value.$ref)){
   const def=schema.definitions?.[value.$ref.split('/').at(-1)];
   refs.set(value.$ref,def);
   visit(def);
  }
  Object.values(value).forEach(visit);
 }
 visit(schema.properties[property]);
 return refs;
}
// Compare referenced definitions too. Never compile or resolve URLs from the candidate.
export function compareConfigSchema(candidate:any){
 if(!candidate?.properties||typeof candidate.properties!=='object'||Array.isArray(candidate.properties))fail('缺少配置规范属性');
 const prior=Object.keys(spec.properties),next=Object.keys(candidate.properties);
 return {base:cliVersion,added:next.filter(k=>!prior.includes(k)),removed:prior.filter(k=>!next.includes(k)),
  changed:prior.filter(k=>next.includes(k)&&(!isDeepStrictEqual(spec.properties[k],candidate.properties[k])||
   !isDeepStrictEqual(dependencies(spec,k),dependencies(candidate,k))))};
}
