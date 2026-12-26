import {readFileSync} from 'node:fs';
import path from 'node:path';
import {state} from './config/paths.js';
import {checkSite,destination,sitePolicy} from './config/site-access.js';
import {publicTransport,loopbackTransport} from './transport/public-http.js';
import {legacyTransport} from './transport/env-proxy.js';
import {leaseProbe} from './orchestration/leases.js';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {powerShell,vaultStamp} from './config/windows.js';
import OpenAI from 'openai';
import {connections,counters} from './providers/client.js';
import {declaredEfforts,modelLevels} from './providers/effort.js';
export {recordUsage} from './providers/client.js';
export {observeSdk,type SdkHooks} from './transport/sdk.js';
import {sdkFetch,observeSdk,type SdkHooks} from './transport/sdk.js';
import {runtime,type Runtime,type RetryNotice} from './transport/retry.js';
import {config,root,fail,WorkerError,type Job} from './policy.js';
const runFile=promisify(execFile);
export function safeEnv(env:NodeJS.ProcessEnv=process.env,platform:NodeJS.Platform=process.platform){
 const keep=platform==='win32'
  ?['SystemRoot','WINDIR','Path','PATH','ComSpec','TEMP','TMP','LOCALAPPDATA','USERPROFILE','APPDATA','ProgramFiles','ProgramW6432','SystemDrive','USERDOMAIN','USERNAME','PATHEXT','RELAY_WSL_DISTRO']
  :['PATH','HOME','USER','LOGNAME','XDG_RUNTIME_DIR','DBUS_SESSION_BUS_ADDRESS','TMPDIR','LANG','LC_ALL','RELAY_WSL_DISTRO'];
 return Object.fromEntries(keep.flatMap(k=>env[k]===undefined?[]:[[k,env[k] as string]]))
}
const cache=new Map<string,{stamp:string,value:Promise<string>,expires:number}>();
async function credential(name:string){
 const stamp=vaultStamp(name),old=cache.get(name);
 if(old&&stamp&&old.stamp===stamp&&old.expires>Date.now())return old.value;
 cache.delete(name);
 const value=readCredential(name);
 if(stamp){
  const entry={stamp,value,expires:Date.now()+60000};
  cache.set(name,entry);
  const clear=()=>{if(cache.get(name)===entry)cache.delete(name)};
  setTimeout(clear,60000).unref();
  value.catch(clear);
 }
 return value;
}
async function readCredential(name:string){
 const pwsh=powerShell();
 const cmd=". (Join-Path (Get-Location) 'vault.ps1') -Action library; [Console]::Out.Write((Read-WorkerValue '"+name+"'))";
 try {const {stdout}=await runFile(pwsh,['-NoLogo','-NoProfile','-NonInteractive','-Command',cmd],{cwd:root,windowsHide:true,timeout:12000,env:safeEnv()});
 const value=stdout.trim();
 if(/^[!-~]+$/.test(value))return value;
 }catch{}
 return fail('无法读取该站点的本机凭据')
}
export function metric(id:string){
 return counters(id,config.providers[id]?.remaining)
}
export function route(job:Job){
 const rate=(id:string)=>{let m=metric(id);return (m.cooldown>Date.now()?10000:0)+(m.remaining===0?9999:0)+m.errors*5+(m.ms||0)/20000-(m.success?1:0)};
 const ids=[...new Set(job.approved_providers)].sort((a,b)=>rate(a)-rate(b));
 if(job.provider!=='auto'){ids.splice(ids.indexOf(job.provider),1);ids.unshift(job.provider)}
 return job.fallback?ids:ids.slice(0,1)
}
export function clientFor(id:string,key:string,request:typeof fetch=globalThis.fetch,clock:Runtime=runtime){
 const p=config.providers[id],{baseURL}=p;
 metric(id);
 const placeholder=p.registered&&p.endpoint_scope==='loopback'&&p.auth_mode==='none';
 const transport={id,baseURL,request,clock,placeholder,upstream_gateway:p.upstream_gateway};
 const client=new OpenAI({apiKey:key,baseURL,timeout:3600000,maxRetries:0,organization:null,project:null,logLevel:'off',
  fetch:sdkFetch(transport)});
 connections.set(client,transport);
 return client
}
export function currentDeskPort():number|undefined{
 try{
  const {port}=JSON.parse(readFileSync(path.join(state,'desk.json'),'utf8'));
  if(Number.isSafeInteger(port)&&port>=1&&port<=65535)return port;
 }catch{/* A standalone terminal may run without a desk. */}
}
export async function connect(id:string){
 checkSite(id);
 const p=config.providers[id];
 if(!p)fail('未知站点');
 const fingerprint=destination(p);
 const local=p.registered&&p.endpoint_scope==='loopback';
 const request=local?loopbackTransport(p.baseURL,currentDeskPort):p.registered?publicTransport(p.baseURL):legacyTransport(globalThis.fetch);
 const value=local&&p.auth_mode==='none'?'local-gateway':
  !p.registered&&p.baseURL.startsWith('http://127.0.0.1:')?'local-test':await credential(p.secret);
 if(!config.providers[id]||destination(config.providers[id])!==fingerprint)fail('站点绑定已变化，请重新核对');
 return clientFor(id,value,request)
}
export function errCode(e:unknown){
 if(e instanceof WorkerError)return e.message;
 if(e instanceof Error&&e.cause instanceof WorkerError)return e.cause.message;
 if(e instanceof OpenAI.APIError)return 'HTTP '+(e.status??'连接失败')+' '+String(e.code??'').replace(/[^a-zA-Z0-9_.-]/g,'').slice(0,32).replace(/sk-.*/,'');
 return '模型或协议错误'
}
// An SDK job already owns an observer. Interactive callers report each start
// separately from waiting and final cleanup, before the network request.
export async function catalog(client:OpenAI,signal?:AbortSignal,progress?:(notice?:RetryNotice,attempt?:number)=>void,timing?:SdkHooks['timing'],check?:()=>void,retry?:SdkHooks['retry']){
 const detach=progress||timing||check||retry?observeSdk(client,{retry,wait:(_,notice)=>progress?.(notice),attempt:(_,n)=>progress?.(undefined,n),timing,check}):undefined;
 const resp=await client.models.list({signal,timeout:3600000,maxRetries:0}).finally(()=>{detach?.();progress?.()});
 const data:any[]=(resp as any).data??(resp as any).models??[];
 const rows=data.slice(0,250).map(m=>({id:String(m.id||m.slug||''),context:Number(m.context_window??m.max_context_window)||null,
   efforts:declaredEfforts(m)}))
   .filter(m=>/^[\w./:-]{1,96}$/.test(m.id)&&!m.id.startsWith('sk-'));
 if(!rows.length)fail('无可访问的模型目录');
 modelLevels.set(client,new Map(rows.map(m=>[m.id,m.efforts])));
 return rows
}
export async function health(id:string,signal?:AbortSignal){
 const t=Date.now();
 let release:(()=>void)|undefined;
 try{
  if(!Object.hasOwn(config.providers,id))fail('未知站点');
  signal?.throwIfAborted();
  checkSite(id);
  release=leaseProbe(id);
  const models=await catalog(await connect(id),signal,undefined,undefined,undefined,sitePolicy(id)?.continuity);
  return {id,ok:true,models,latency_ms:Date.now()-t,metrics:metric(id)}
 }catch(e){return {id,ok:false,error:errCode(e)}}
 finally{release?.()}
}
