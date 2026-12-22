import {directRoutes} from '../runtime/direct-route.js';
import {config} from '../task-policy.js';
import {destination} from '../config/site-access.js';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {fail} from '../core/errors.js';
import {requireActive,instructionScope} from '../permissions/active.js';
import {loadInstructions} from '../extensions/runtime.js';
import {requireCurrentConfig} from '../config/snapshot.js';
import {prepareJob,stageJob} from '../state.js';
import type {Files} from '../policy.js';
import {assertAdmission,type Scheduled} from '../orchestration/scheduler.js';
import {append,head,mutate} from '../sessions/events.js';
import {put} from '../sessions/records.js';
import {recordFacts} from '../sessions/facts.js';
import {once,operationResult,store,type Store} from '../storage/database.js';
import {deskSubmission,inputManifest} from './scope.js';
import {splitReview,reviewCopy} from './copy-review.js';

const domain='desk:submission';
// Older upload clients omit operation_id. Retries of a reviewed upload
// must still return the same receipt, even from another panel process.
function reviewedOperation(proof:string){
 const id=store().vault.digest(domain+'\0'+proof);
 return [id.slice(0,8),id.slice(8,12),'4'+id.slice(13,16),'8'+id.slice(17,20),id.slice(20,32)].join('-');
}
type Receipt={id:string,operation_id:string};
export function submissionReceipt(input:unknown){
 const {operation_id}=z.strictObject({operation_id:z.uuid()}).parse(input);
 return operationResult<Receipt>(store(),domain,operation_id)??{operation_id,state:'unknown'};
}

// File bytes never enter the receipt table. The payload fingerprint binds the
// operation to the ordered selection, content hashes, permissions and plan.
export function submitDesk(input:unknown,content?:readonly Buffer[]){
 const {request,choice}=splitReview(input);
 const {job,files,operation_id=choice?reviewedOperation(choice.proof):randomUUID(),schedule,project_id,instruction_ids,command_rules,auto_backups}=deskSubmission(request,content);
 const pending=reviewCopy(files,['new',request,job.approved_providers.map(p=>destination(config.providers[p]))],choice);
 if(pending)return pending;
 // Keep the original receipt format for clients predating project settings.
 const {project_id:_,...submitted}=job;
 const payload:unknown[]=[submitted,inputManifest(files),schedule];
 if(auto_backups)payload.push({auto_backups});
 if(command_rules)payload.push({command_rules});
 if(project_id)payload.push({project_id,instruction_ids});
 const prior=()=>operationResult<Receipt>(store(),domain,operation_id,payload);
 const saved=prior();
 if(saved)return saved;
 const id=randomUUID();
 const entry:Scheduled=prepareJob(id,job,job.provider,files,undefined,schedule?'queued':undefined);
 if(auto_backups)entry.context!.autoRoute=directRoutes(entry);
 if(command_rules)entry.context!.commandRules=command_rules;
 if(instruction_ids){
  const notes=loadInstructions(instructionScope(entry),files,new Set(instruction_ids));
  if(notes.issues.length)fail(notes.issues[0].id+' · '+notes.issues[0].reason+'。请核对或取消勾选该说明');
  if(notes.receipts.length!==instruction_ids.length)fail('所选项目说明已停用或不存在，请重新选择');
  entry.context!.extensions=notes;
 }
 if(schedule)entry.schedule={...schedule,input_bytes:[...files.values()].reduce((n,data)=>n+data.length,0)};
 return commitSubmission(entry,files,{domain,operation_id,payload},()=>({id,operation_id}));
}

// The snapshot is private until publication. Linked submissions can register
// the source relation and the delivery receipt in the same transaction.
export function commitSubmission<T>(entry:Scheduled,files:Files,
 {domain,operation_id,payload}:{domain:string,operation_id:string,payload:unknown},commit:(s:Store,created:Scheduled)=>T,before?:(s:Store)=>void){
 const {id,provider,job,schedule}=entry;
 const size=[...files.values()].reduce((total,file)=>total+file.length,0);
 const prior=()=>operationResult<T>(store(),domain,operation_id,payload);
 try{
  return stageJob(entry,files,()=>mutate(id,s=>{
   // Discard only our uncommitted snapshot if a second process won the race.
   if(prior())fail('任务已创建');
   return once<T>(s,domain,operation_id,payload,()=>{
    before?.(s);
    const unbound=entry.context?.projectProposal&&!entry.job.bundle&&!files.size&&entry.status==='awaiting_confirmation';
    if(unbound)requireActive({...entry,context:{...entry.context,projectProposal:undefined}},'workspace');
    else requireActive(entry,'workspace');
    requireCurrentConfig(entry.assistant_id??'default',entry.context!.configSnapshot);
    if(schedule){
     for(const dep of schedule.depends_on)head(s,dep);
     if(schedule.deadline!==undefined&&schedule.deadline<=Date.now())fail('请设置未来的排队截止时间');
    }else if(!unbound)assertAdmission([{provider,bytes:size,tokens:(job.token_reservation??job.token_budget)}]);
    const at=Date.now(),created=put(s,entry,0,at);
    append(s,id,'task.created',{requested:created.job.effort,turns:0,scheduled:!!schedule},at);
    recordFacts(s,undefined,created,[]);
    return commit(s,created);
   });
  }));
 }catch(error){
  const duplicate=prior();
  if(duplicate)return duplicate;
  throw error;
 }
}
