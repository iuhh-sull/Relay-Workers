import {legacySite,validLegacy} from '../config/legacy-sites.js';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import {createTwoFilesPatch} from 'diff';
import {checkText,fail,jobInput,safeName,textFile} from '../policy.js';
import {UUID} from '../sessions/events.js';
import {digest,json,source,inventory} from './source.js';

const providerId=z.string().regex(/^[a-z][a-z0-9_-]{1,30}$/);
const backend=z.enum(['codex','sdk']);
const profiles=z.strictObject({
 providers:z.record(providerId,z.strictObject({
  backend:backend.default('codex'),baseURL:z.url(),secret:z.string(),model:z.string().min(1).max(256),
  remaining:z.number().nonnegative().optional(),effort:z.enum(['none','minimal','low','medium','high','xhigh','max']).optional()
 })),
 roles:z.record(z.string().min(1).max(128),z.string().min(1).max(1500))
});
const hash=z.string().regex(/^[0-9a-f]{64}$/);
const count=z.int().nonnegative();
const record=z.object({
 id:z.string().regex(UUID),job:jobInput,provider:providerId,backend,model:z.string().min(1).max(256),
 created:z.iso.datetime(),updated:z.iso.datetime(),revision:z.int().positive(),event:count.optional(),reply:count.optional(),
 status:z.enum(['awaiting_confirmation','running','answered','interrupted','completed','failed','closed','cancelled']),
 staged:hash,meter:z.object({turns:count,used:count,tools:count}),
 result:z.object({folder:z.string().optional(),partial:z.boolean().optional(),artifacts:z.array(z.unknown()).optional(),
  patch:z.boolean().optional(),count:count.optional(),patchSkipped:count.optional(),evidence:z.array(z.unknown()).optional(),
  tests:z.array(z.unknown()).optional()}).optional()
});
const manifest=z.strictObject({artifacts:z.array(z.strictObject({
 file:z.string(),bytes:count,sha256:z.union([hash,z.literal('')]),status:z.enum(['modified','added','deleted'])
})).max(1000),skipped:count});
const key=(name:string)=>safeName(name).normalize('NFC').toLowerCase();

function validateSettings(raw:Buffer){
 const cfg=profiles.parse(json(raw));
 if(!Object.keys(cfg.providers).length||!Object.keys(cfg.roles).length)fail('导出配置缺少站点或角色');
 for(const [id,p] of Object.entries(cfg.providers)){
  const addr=new URL(p.baseURL);
  const fixed=legacySite(id);
  const label=fixed?id.toUpperCase()+'_API_KEY':'WORKER_'+id.toUpperCase().replaceAll('-','_')+'_KEY';
  if(p.secret!==label||addr.username||addr.password||addr.search||addr.hash||p.baseURL.endsWith('/')||
    (addr.protocol!=='https:'&&!(addr.protocol==='http:'&&['127.0.0.1','[::1]'].includes(addr.hostname)))||
    !validLegacy(id,p.baseURL,p.secret,p.backend))
    fail('旧站点绑定无效，请核对导出配置');
  checkText(p.model);
 }
 for(const text of Object.values(cfg.roles))checkText(text);
 return cfg;
}

export function inspect(directory:string){
 const {files,list,load}=source(directory);
 const config=validateSettings(load('profiles.json',2));
 const jobs=[];
 const names=list('');
 for(const id of names.includes('jobs')?list('jobs'):[]){
  if(!UUID.test(id))fail('任务目录名无效');
  const root='jobs/'+id+'/';
  const entries=list(root);
  const task=record.parse(json(load(root+'task.json')));
  const provider=config.providers[task.provider];
  if(task.id!==id||!provider||task.backend!==provider.backend||!task.job.approved_providers.includes(task.provider)||
     !Object.hasOwn(config.roles,task.job.role)||Date.parse(task.updated)<Date.parse(task.created))
   fail('任务编号、角色、时间或站点与导出配置不符');
  const snapshot=load(root+'snapshot.json',96);
  if(digest(snapshot)!==task.staged)fail('旧版输入快照校验失败');
  const base=new Map<string,{name:string,hash:string,data:Buffer}>();
  for(const [name,encoded] of z.array(z.tuple([z.string(),z.string()])).max(1000).parse(json(snapshot))){
   const k=key(name),data=Buffer.from(encoded,'base64');
   if(base.has(k)||data.toString('base64')!==encoded)fail('快照条目重复或格式无效');
   base.set(k,{name,hash:digest(data),data});
  }
  if(entries.includes('events.jsonl')){
   let cursor=0;
   for(const line of load(root+'events.jsonl',10).toString().split('\n')){
    if(!line.trim())continue;
    const seq=count.parse(JSON.parse(line).event);
    if(seq<=cursor||seq>(task.event??Infinity))fail('旧任务事件序号异常');
    cursor=seq;
   }
  }
  const result=task.result;
  const latest=task.backend==='sdk'?0:(task.reply??0)+(result?.partial?1:0);
  const turns=entries.includes('turns')?list(root+'turns'):[];
  if(turns.some(t=>!/^\d{1,9}$/.test(t)||String(Number(t))!==t||t==='0'))fail('旧轮次目录无效');
  const folders=turns.map(Number);
  if(entries.includes('manifest.json'))folders.unshift(0);
  if((result?.folder||result?.count!==undefined)&&!folders.includes(latest))fail('缺少任务成果目录');
  let changes=0,checked=0,missing=0,patches_checked=0,patches_unverified=0;
  for(const n of folders){
   const dir=root+(n?'turns/'+n+'/':'');
   const contents=list(dir),m=manifest.parse(json(load(dir+'manifest.json',2)));
   const current=n===latest&&result?.count!==undefined;
   if(current&&(result.count!==m.artifacts.length||m.skipped!==result.patchSkipped||
      !isDeepStrictEqual(result.artifacts,m.artifacts.slice(0,50))||result.patch!==contents.includes('changes.patch')))
    fail('旧成果清单与任务记录不一致');
   if(m.skipped>m.artifacts.length)fail('补丁跳过数量异常');
   const patch=contents.includes('changes.patch')?load(dir+'changes.patch'):undefined;
   const rebuild=task.job.output.includes('patch')&&!m.skipped&&task.job.output.includes('artifacts');
   let rebuilt='';
   if(contents.includes('tests.json')){
    const rows=z.array(z.record(z.string(),z.unknown())).parse(json(load(dir+'tests.json')));
    const evidence=current&&result?.evidence;
    if(evidence&&evidence.length&&!isDeepStrictEqual(rows.slice(-evidence.length),evidence))
     fail('测试记录与任务摘要不一致');
    if(current&&result.tests&&!isDeepStrictEqual(rows.map(({code,timeout})=>({code,timeout})),result.tests))
     fail('测试记录与 SDK 摘要不一致');
   }else if(task.job.output.includes('test_report'))fail('缺少测试报告');
   const seen=new Set<string>();
   for(const row of m.artifacts){
    const k=key(row.file),before=base.get(k);
    if(seen.has(k)||before&&before.name!==row.file||(row.status==='added')===!!before)
     fail('成果路径重复或与输入基线冲突');
    seen.add(k);changes++;
    let data:Buffer|undefined;
    if(row.status==='deleted'){
     if(row.sha256||row.bytes)fail('删除记录异常');
    }else{
     if(!row.sha256||row.sha256===before?.hash)fail('变更哈希无效');
     if(!task.job.output.includes('artifacts')){missing++;continue}
     data=load(dir+'files/'+row.file,32);
     if(data.length!==row.bytes||digest(data)!==row.sha256)fail('旧成果长度或哈希不符');
     checked++;
    }
    if(rebuild){
     const left=before?textFile(before.data):'',right=data?textFile(data):'';
     if(left===undefined||right===undefined||left.length+right.length>300000||rebuilt.length>1000000)
      fail('旧补丁范围与成果不符');
     const piece=createTwoFilesPatch(before?'a/'+row.file:'/dev/null',data?'b/'+row.file:'/dev/null',
      left,right,'','',{maxEditLength:1500,timeout:300});
     if(!piece)fail('无法核实旧版补丁');
     rebuilt+=piece;
    }
   }
   if(rebuild){
    if(!Buffer.from(rebuilt).equals(patch??Buffer.alloc(0)))fail('旧补丁内容与成果不符');
    if(patch)patches_checked++;
   }else if(patch||m.skipped)patches_unverified++;
  }
  jobs.push({id,phase:task.status,turns:folders.length,changes,checked,missing,patches_checked,patches_unverified});
 }
 const index=inventory(files);
 const archive=digest(JSON.stringify(index));
 return {files,header:{format:1,archive,index,jobs,providers:Object.keys(config.providers).length,roles:Object.keys(config.roles).length}};
}
