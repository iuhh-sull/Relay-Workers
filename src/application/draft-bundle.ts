import {taskCompute} from './sandbox.js';
import {writeSnapshot} from '../permissions/input-snapshot.js';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {dataRoot} from '../config/paths.js';
import {plain} from '../config/location.js';
import {fail,jobInput,safeName,validate,type Files,type Job} from '../policy.js';
import {access,dir,read,snapshot,type RecordJob} from '../state.js';
import {append,cancelled,mutate} from '../sessions/events.js';
import {current,put} from '../sessions/records.js';
import {recordFacts} from '../sessions/facts.js';
import {once,operationResult,store,type Store} from '../storage/database.js';
import {requireActive,instructionScope} from '../permissions/active.js';
import {loadInstructions} from '../extensions/runtime.js';
import {lookupWorkspace} from '../permissions/workspaces.js';
import {pendingProposal} from './project-intent.js';
import {deskSubmission,inputManifest} from './scope.js';
import {splitReview,reviewCopy} from './copy-review.js';
import type {Scheduled} from '../orchestration/scheduler.js';

const binding=z.strictObject({job_id:z.uuid(),revision:z.int().positive(),expected_version:z.int().positive(),
 operation_id:z.uuid(),mask_identity:z.boolean().default(false),bundle:jobInput.shape.bundle,
 files:z.array(z.strictObject({file:z.string().min(1).max(200),relative_path:z.string().min(1).max(200).optional(),
  data:z.literal('')})).min(1).max(500)});
type Payload=z.infer<typeof binding>;
const domain='desk:bind';
type Receipt={ok:true,job_id:string,operation_id:string,bundle:string,files:{file:string,sha256:string}[],revision:number,version:number};

export function canBindDraft(r:RecordJob){
 return r.status==='awaiting_confirmation'&&r.backend==='codex'&&!r.pid&&!r.from&&!r.handoff&&
  r.job.workspace==='isolated-copy'&&!r.job.bundle&&!r.job.selected_files&&!r.context?.included&&
  !r.context?.bundleBind&&!r.reply&&!r.meter.turns;
}
function pending(r:RecordJob,q:Pick<Payload,'expected_version'|'revision'>){
 if(!canBindDraft(r)||r.event!==q.expected_version||r.revision!==q.revision||cancelled(r.id))
  fail('仅可给未绑定副本的待确认草稿添加目录，请核对当前版本');
}
const exists=(name:string)=>!!fs.lstatSync(name,{throwIfNoEntry:false});

// The browser supplies filtered bytes, never a host path. Prepare the inbox
// directory and sealed snapshot off-lock. A single SQLite transaction switches
// the task to the new snapshot and records the exact authorization receipt.
export function bindDraftBundle(input:unknown,content?:readonly Buffer[]){
 const {request,choice}=splitReview(input);
 const q=binding.parse(request);
 if(!content||content.length!==q.files.length)fail('请重新选择本机副本，上传清单不完整');
 const r=read(q.job_id);
 if(r.context?.reviewWorkspace?.inherit)fail('继承副本需在工作区核对，不能用上传文件替换');
 const {files}=deskSubmission({task:r.job.task,provider:r.provider,access:'read',
  mask_identity:q.mask_identity,files:q.files},content);
 const review=reviewCopy(files,['bind',q,r.provider,r.context?.destination],choice,false,!!pendingProposal(r)?.selected_files);
 if(review)return review;
 const selected_files=inputManifest(files).map(({file,sha256})=>({file,sha256}));
 const proposed=pendingProposal(r)?.selected_files;
 if(proposed){
  const hashes=new Map(selected_files.map(item=>[item.file,item.sha256]));
  if(hashes.size!==proposed.length||proposed.some(({file,sha256})=>!hashes.has(file)||sha256&&hashes.get(file)!==sha256))
   fail('请按草稿指定的文件清单导入工作区');
 }
 const fingerprint=[q,selected_files];
 const previous=operationResult<Receipt>(store(),domain,q.operation_id,fingerprint);
 if(previous)return previous;
 pending(r,q);
 if(snapshot(r).size)fail('草稿已有输入，不能替换原副本');
 const alias=safeName(q.bundle??r.job.project_id??('bundle-'+r.id.replaceAll('-','')));
 const defaults=access(r.job)?{}:{tools:['filesystem',...r.job.tools],file_access:'read'};
 const job=jobInput.parse({...r.job,...defaults,bundle:alias,classification:'approved-copy',selected_files});
 validate(job);
 requireActive({...r,job});
 const folder=dir(r.id),inbox=path.join(dataRoot,'inbox');
 fs.mkdirSync(inbox,{recursive:true,mode:0o700});
 plain(dataRoot,true);plain(inbox,true);plain(folder,true);
 const destination=path.join(inbox,alias);
 const scratch=fs.mkdtempSync(path.join(inbox,'.bind-'));
 let published=false;
 try{
  for(const [name,bytes] of files){
   const file=path.join(scratch,name);
   fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
   if(!Buffer.isBuffer(bytes))fail('请用导入工作区添加大文件');
   fs.writeFileSync(file,bytes,{flag:'wx',mode:0o600,flush:true});
  }
  return commitDraft(r,q,job,files,{domain,payload:fingerprint,operation_id:q.operation_id},(_s,next)=>{
   if(lookupWorkspace(alias,_s)||exists(destination))fail('项目包已存在，请使用其他名称或直接引用已有项目包');
   fs.renameSync(scratch,destination);published=true;
   return {ok:true,job_id:r.id,operation_id:q.operation_id,bundle:alias,files:selected_files,revision:next.revision,version:next.event!};
  });
 }catch(error){
  if(published)fs.rmSync(destination,{recursive:true,force:true});
  throw error;
 }finally{fs.rmSync(scratch,{recursive:true,force:true})}
}

// Both the browser upload and a local workspace attach to the original draft.
// Publish the grant and the task under the same version check and writer lock.
export function commitDraft<T>(r:RecordJob,q:Pick<Payload,'expected_version'|'revision'>,job:Job,files:Files,
 {domain,payload,operation_id}:{domain:string,payload:unknown,operation_id:string},
 publish:(s:Store,next:RecordJob)=>T,workspaceVersion?:number){
 pending(r,q);
 if(snapshot(r).size)fail('草稿已有输入，不能替换原副本');
 const folder=dir(r.id),temp=path.join(folder,'.bind-'+randomUUID());
 let target='';
 const size=[...files.values()].reduce((sum,b)=>sum+b.length,0);
 plain(folder,true);
 let sealed=false;
 try{
  const staged=writeSnapshot(temp,r.id,files,store().vault,false,!!workspaceVersion);
  target=path.join(folder,'snapshot-'+staged+'.json');
  return mutate(r.id,s=>once<T>(s,domain,operation_id,payload,()=>{
   const prior:Scheduled=current(s,r.id);
   pending(prior,q);
   if(s.db.prepare('SELECT 1 FROM leases WHERE job=?').get(r.id))fail('任务正在启动，请刷新后核对');
   const now=Date.now(),revision=prior.revision+1;
   const next:Scheduled={...prior,job,staged,revision,event:q.expected_version+1,context:{...prior.context,
    projectId:job.bundle,workspaceVersion,bundleBind:{operation_id,revision}}};
   if(job.compute)next.compute=taskCompute(job.compute);
   if(files.copy_report)next.context!.copyReport=files.copy_report;
   delete next.context!.projectProposal;
   delete next.context!.reviewWorkspace;
   if(!job.command_review)delete next.context!.commandRules;
   if(workspaceVersion!==undefined)next.context!.extensions=loadInstructions(instructionScope(next),files);
   if(prior.schedule)next.schedule={...prior.schedule,input_bytes:size};
   const result=publish(s,next);
   requireActive(next,'workspace');
   if(exists(target))fail('已有同名快照，请核对原任务');
   fs.renameSync(temp,target);sealed=true;
   const entry=put(s,next,q.expected_version,now);
   append(s,r.id,'task.updated',{checkpoint:'bind_bundle'},now);
   recordFacts(s,prior,entry,[{kind:'approval',data:{action:'bind_bundle',bundle:job.bundle,revision,staged,count:files.size}}]);
   return result;
  }));
 }catch(error){
  if(sealed)fs.rmSync(target,{force:true});
  throw error;
 }finally{fs.rmSync(temp,{force:true})}
}
