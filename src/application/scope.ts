import {contentHash,smallContent} from '../permissions/file-content.js';
import {maskCopyIdentity} from '../privacy.js';
import {recordInput} from '../permissions/copy-report.js';
import {uploadWarning} from '../permissions/scan-index.js';
import {checkBinary,isBinaryAsset,nativeInput} from '../permissions/binary-scan.js';
import {CopyIgnore} from '../../shared/copy-ignore.js';
import {z} from 'zod';
import {access,cancelled,persist,read,snapshot,type RecordJob} from '../state.js';
import {checkText,config,fail,jobInput,safeName,textFile,validate,type Files} from '../policy.js';
import {taskScope} from '../permissions/task.js';
import {instructionScope} from '../permissions/active.js';
import {checkInstructionReceipts,loadInstructions,type Receipt} from '../extensions/runtime.js';
import {planInput} from '../orchestration/plan.js';
import type {Scheduled} from '../orchestration/scheduler.js';

const digest=contentHash;
const levels=['text','read','write','exec'] as const;
const submitted=z.strictObject({task:z.string(),provider:z.string(),role:z.string().optional(),assistant_id:z.string().optional(),
 compute:jobInput.shape.compute,operation_id:z.uuid().optional(),schedule:planInput.optional(),
 config_version:z.int().nonnegative().optional(),model:z.string().optional(),effort:z.string().optional(),continuity:jobInput.shape.continuity,
 command_review:jobInput.shape.command_review,command_rules:z.string().max(32768).optional(),
 cli:jobInput.shape.cli,access:z.enum([...levels,'research']).default('text'),fallback:z.boolean().default(false),
 backup:z.string().optional(),auto_backups:z.array(z.string()).min(1).max(7).optional(),search:z.boolean().default(false),token_reservation:jobInput.shape.token_reservation,token_budget:jobInput.shape.token_budget,timeout:jobInput.shape.timeout,max_turns:jobInput.shape.max_turns,
 project_id:jobInput.shape.project_id,project_version:jobInput.shape.project_version,
 instruction_ids:z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,95}$/)).min(1).max(16).optional(),
 mask_identity:z.boolean().optional(),
 files:z.array(z.strictObject({file:z.string().min(1).max(200),relative_path:z.string().min(1).max(200).optional(),
  data:z.string().max(Math.ceil(32*1024*1024/3)*4)})).max(500).default([])});

// The browser hands us bytes, never a host path. This route does not look up
// an inbox, project, saved extension, terminal buffer or another task.
export function deskSubmission(input:unknown,content?:readonly Buffer[]){
 const {access:level,files:uploads,mask_identity,backup,auto_backups,fallback,search,operation_id,schedule,project_id,instruction_ids,command_rules,...values}=submitted.parse(input);
 if(command_rules!==undefined&&(!values.command_review||!command_rules.trim()||command_rules.includes('\0')||
    Buffer.byteLength(command_rules)>32768))fail('请先启用命令确认，规则文件不超过 32 KiB');
 if(project_id)checkText(project_id);
 if(instruction_ids&&(!project_id||!uploads.length||new Set(instruction_ids).size!==instruction_ids.length))
  fail('项目说明需指定项目编号、所选副本和不重复的说明编号');
 const {provider}=values;
 const site=(name:string)=>Object.hasOwn(config.providers,name)&&config.providers[name].backend==='codex';
 if(!site(provider))fail('请选择交互站点');
 if(auto_backups){
  if(!fallback||backup||new Set([provider,...auto_backups]).size!==1+auto_backups.length||auto_backups.some(id=>!site(id)))
   fail('自动切站需明确选择其他站点，不可与手动接力同时启用');
  if(instruction_ids)fail('项目说明按站点授权，使用说明时请关闭自动切站');
 }else if(fallback!==!!backup||backup&&(!site(backup)||backup===provider))fail('请明确选择另一个候选站点');
 const copy=level==='read'||level==='write'||level==='exec';
 if(!copy&&uploads.length)fail('纯文字和公开检索不能附带文件');
 if(level==='read'&&!uploads.length)fail('只读任务请至少选择一个副本');
 const files:Files=new Map(),names=new Set<string>(),dirs=new Set<string>();
 const excluded=new CopyIgnore();
 let size=0,received=0;
 if(content&&content.length!==uploads.length)fail('上传清单不完整');
 for(const [index,{file,relative_path,data}] of uploads.entries()){
  const leaf=safeName(file),name=safeName(relative_path??leaf),key=name.normalize('NFC').toLowerCase();
  if(excluded.excludes(name))fail('忽略规则和保留路径不得交付');
  if(leaf.includes('/')||name.split('/').at(-1)!==leaf)fail('请保留原文件名，只能添加任务内相对目录');
  if(names.has(key)||dirs.has(key))fail('请为副本指定不重复的相对路径');
  for(let i=key.indexOf('/');i!==-1;i=key.indexOf('/',i+1)){
   const parent=key.slice(0,i);
   if(names.has(parent))fail('副本文件与目录同名，请调整相对路径');
   dirs.add(parent);
  }
  const bytes=content?content[index]:Buffer.from(data,'base64');
  if(content?data!=='':bytes.toString('base64')!==data)fail('文件内容不完整');
  if(bytes.length>32*1024*1024||(received+=bytes.length)>64*1024*1024)fail('副本单个最多 32 MiB，合计最多 64 MiB');
  const txt=textFile(bytes);
  if(txt===undefined){
   const cli=level==='exec'&&!values.command_review&&!!values.compute?.workspace_cli;
   if(!cli&&!isBinaryAsset(name))fail('不支持的二进制文件，请在副本内执行时开启工作区 CLI');
   recordInput(files,name,checkBinary(bytes,name,cli)??(nativeInput(bytes)?{file:name,reason:'native'}:undefined));
  }else recordInput(files,name,uploadWarning(bytes,txt,name,!!mask_identity));
  const copy=mask_identity&&txt!==undefined?Buffer.from(maskCopyIdentity(txt,name)):bytes;
  size+=copy.length;
  if(copy.length>32*1024*1024||size>64*1024*1024)fail('遮蔽后副本单个最多 32 MiB，合计最多 64 MiB');
  names.add(key);files.set(name,copy);
 }
 const web=search||level==='research';
 const job=jobInput.parse({...values,project_id,effort:values.effort||undefined,classification:files.size?'approved-copy':'public',
  approved_providers:auto_backups?[provider,...auto_backups]:backup?[provider,backup]:[provider],fallback,
  workspace:copy?'isolated-copy':'text',tools:[...(level==='exec'?['filesystem','shell']:copy?['filesystem']:[]),...(web?['research']:[])],
  file_access:level==='read'||level==='write'?level:undefined,network:web?'public-search':'disabled'});
 validate(job);
 return {job,files,size,operation_id,schedule,project_id,instruction_ids,command_rules,auto_backups};
}

export function inputManifest(files:Files){
 return Array.from(files,([file,b])=>({file,bytes:b.length,sha256:digest(b),text:Buffer.isBuffer(b)?textFile(b)!==undefined:b.text&&b.length<=33554432}));
}

const pending={job_id:z.uuid(),revision:z.int().positive(),expected_version:z.int().positive()};
const request=z.discriminatedUnion('op',[
 z.strictObject({...pending,op:z.literal('preview'),file:z.string().min(1).max(200),sha256:z.string().regex(/^[a-f0-9]{64}$/)}),
 z.strictObject({...pending,op:z.literal('narrow'),operation_id:z.uuid(),level:z.enum(levels),search:z.boolean(),
  files:z.union([z.array(z.string().min(1).max(200)).max(20000),z.array(z.int().nonnegative()).max(20000)]),keep_backup:z.boolean().default(false)})
]);

function currentLevel(r:RecordJob){return access(r.job)||'text'}

// No approval via MCP. The original snapshot remains sealed. All later stages
// (including wake, followup and handoff) consume the filtered snapshot.
export function localScope(input:unknown){
 const q=request.parse(input);
 const r:Scheduled=read(q.job_id);
 if(q.op==='narrow'&&r.context?.lastScope?.operation===q.operation_id){
  if(r.context.lastScope.digest!==digest(Buffer.from(JSON.stringify(q))))fail('同一操作编号不能修改范围');
  return r.context.lastScope.receipt;
 }
 if(!(r.status==='awaiting_confirmation'||r.status==='queued'&&r.schedule)||r.pid||
    r.event!==q.expected_version||r.revision!==q.revision||cancelled(r.id))
  fail('任务已变化，请重新核对权限');
 if(q.op==='preview'){
  const b=snapshot(r,{lazy:true}).get(q.file);
  if(!b||q.sha256!==digest(b))fail('文件不在本次范围内或摘要不匹配');
  const body=textFile(smallContent(b));
  if(body===undefined)fail('二进制文件请在本机检查，或从此次授权中移除');
  return {file:q.file,sha256:q.sha256,bytes:b.length,text:body.slice(0,65536),truncated:body.length>65536};
 }
 if(r.from)fail('接力材料请在原站重新选择');
 const files=snapshot(r);
 const before=taskScope(r.job);
 if(levels.indexOf(q.level)>levels.indexOf(currentLevel(r))||
    q.search&&r.job.network!=='public-search'||q.keep_backup&&!r.job.fallback)fail('只能缩小当前任务权限');
 // Compact indices reference only this immutable, revision-bound snapshot.
 const names=[...files.keys()];
 const keepFiles=q.files.map(item=>typeof item==='string'?item:names[item]);
 const selected=new Set(keepFiles);
 if(selected.size!==keepFiles.length||keepFiles.some(f=>!files.has(f))||q.level==='text'&&q.files.length)
  fail('文件清单超出当前范围，纯文字模式不能携带文件');
 const approved=q.keep_backup?r.job.approved_providers:[r.provider];
 const copy=q.level!=='text';
 const job=jobInput.parse({...r.job,classification:!selected.size&&r.job.classification==='approved-copy'?'sanitized':r.job.classification,command_review:q.level==='exec'?r.job.command_review:undefined,provider:r.provider,fallback:q.keep_backup,approved_providers:approved,
  workspace:copy?'isolated-copy':'text',bundle:copy&&selected.size?r.job.bundle:undefined,
  selected_files:copy&&selected.size&&r.job.bundle?keepFiles.map(file=>({file,sha256:digest(files.get(file)!)})):undefined,
  tools:q.level==='exec'?r.job.tools.filter(t=>q.search||t!=='research'):copy?['filesystem',...(q.search?['research']:[])]:q.search?['research']:[],
  file_access:copy&&q.level!=='exec'?q.level:undefined,
  network:q.search?'public-search':'disabled'});
 validate(job);
 const included=[...files.keys()].filter(k=>selected.has(k));
 if(r.schedule)r.schedule.input_bytes=included.reduce((total,name)=>total+files.get(name)!.length,0);
 r.context={...r.context,included};
 if(r.context.copyReport&&selected.size!==files.size){
  const report=r.context.copyReport;
  const warnings=report.warnings.filter((w:{file:string})=>selected.has(w.file));
  r.context.copyReport={...report,warnings,warning_count:warnings.length};
 }
 if(!q.keep_backup)delete r.context.autoRoute;
 if(!job.command_review)delete r.context.commandRules;
 // Do not retain instructions extracted from an excluded material.
 const notes=r.context.extensions;
 if(notes?.receipts?.length){
  const receipts:Receipt[]=notes.receipts;
  const keep=receipts.filter((receipt,i)=>{
   const resource=notes.resources?.[i];
   if(resource)return selected.has(resource);
   return keepFiles.some(f=>digest(files.get(f)!)===receipt.sha256);
  });
  if(!keep.length)delete r.context.extensions;
  else{
   const context=instructionScope(r);
   try{checkInstructionReceipts(context,keep)}
   catch{fail('请先移除已失效的项目说明副本，再保存权限')}
   if(keep.length!==receipts.length){
    const retained=loadInstructions(context,new Map(included.map(f=>[f,files.get(f)!])),new Set(keep.map(e=>e.id)));
    if(retained.receipts.length!==keep.length||retained.receipts.some((e,i)=>e.grant!==keep[i].grant||
       e.generation!==keep[i].generation||e.digest!==keep[i].digest))fail('项目说明已变化，请重新核对');
    r.context.extensions=retained;
   }
  }
 }else if(selected.size!==files.size||!job.bundle)delete r.context.extensions;
 r.job=job;r.revision++;
 const receipt={job_id:r.id,revision:r.revision,version:q.expected_version+1,scope:taskScope(job),files:included};
 r.context.lastScope={operation:q.operation_id,digest:digest(Buffer.from(JSON.stringify(q))),receipt};
 persist(r,q.expected_version,[{kind:'approval',data:{action:'narrow',before,...receipt}}]);
 return receipt;
}
