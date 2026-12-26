import {persistentInfo} from './persistent.js';
import {executionPhase} from '../runtime/execution-phase.js';
import {currentChanges} from '../runtime/change-preview.js';
import {resources} from '../runtime/task-resources.js';
import {workspaceSyncInfo} from '../runtime/workspace-sync.js';
import {createHash} from 'node:crypto';
import {messages,access,cancelled,type RecordJob} from '../state.js';
import {capabilities} from '../orchestration/control.js';
import {paused} from '../orchestration/scheduler.js';
import {rehearsal} from '../core/variant.js';
import {allowedTools,toolSummary,inventory} from '../permissions/live-tools.js';
import {scopedJob} from '../permissions/toolset.js';
import {activeIssue,projectAccess} from '../permissions/active.js';
import {windowCount,threshold} from '../context/index.js';
import {choice,commandDigest} from '../runtime/command-review.js';
import {processSummary} from './process-settings.js';
import {store} from '../storage/database.js';
import {recordState} from '../storage/history.js';

// A live response is a delta against exactly one full detail. Never carry
// files, approvals or results across a change of turn, revision or terminal.
export function liveKey(r:RecordJob,live:boolean){
 if(r.status!=='running'||!r.event||cancelled(r.id))return;
 return createHash('sha256').update(JSON.stringify([r.id,r.revision,r.generation,r.reply,live,r.provider,r.model,
  r.job.effort,r.result?.manifest_sha256,r.result?.patch_sha256,r.context?.configVersion])).digest('hex');
}
export function commandReview(r:RecordJob,enabled:boolean|undefined,staged=false){
 if(!inventory(r)?.structured&&!enabled)return;
 return {rules_digest:r.context?.commandRules?commandDigest(r.context.commandRules):undefined,
  rules:staged?r.context?.commandRules:undefined,
  pending:r.pid&&r.status==='running'&&r.context?.approval?.kind==='command'&&r.context.approval.decision==='prompt'&&
   !choice(r.id,r.context.approval)?r.context.approval:undefined};
}

export function liveDetail(r:RecordJob,live:boolean,key:unknown,after:unknown){
 if(typeof key!=='string'||key!==liveKey(r,live)||!Number.isSafeInteger(after)||Number(after)<1||Number(after)>r.event!)return;
 const id=r.id,s=store(),caps=capabilities(r);
 const effective=!rehearsal&&r.backend==='codex'?scopedJob(r.job,allowedTools(r)):r.job;
 // A queue can contain a thousand messages. Read its bodies only on a
 // queue event, including claim, settle, edit and clear.
 const queueChanged=after!==r.event&&s.db.prepare(
  "SELECT 1 FROM events WHERE job=? AND seq>? AND seq<=? AND kind GLOB 'message.*' LIMIT 1"
 ).get(id,Number(after),r.event!);
 const fields={
  execution_phase:rehearsal?undefined:executionPhase(r),
  compute:r.compute,applied_compute:r.context?.appliedCompute,resources:resources(r),agents:r.context?.agents,changes:currentChanges(r),oom:r.context?.oom,
  persistent:persistentInfo(r),...recordState(s,id),event:r.event,updated:r.updated,usage:r.meter,activity:r.activity.slice(-4),history:r.activity,
  interactions:r.interactions??0,preview_text:r.preview_text,retry:r.retry,limit:r.limit,error:r.error,
  partial_text:r.partial_text,permission_notice:r.context?.permissionNotice,scope_conflict:activeIssue(r),workspace_notice:projectAccess(r).notice,
  tool_status:rehearsal?undefined:toolSummary(r),workspace_sync:workspaceSyncInfo(r),process_settings:processSummary(r),
  command_review:commandReview(r,effective.command_review),tools:effective.tools,network:effective.network,level:access(effective),
  paused:paused(id),stuck:r.context?.stuck,capabilities:caps,turnId:caps.turnId,window:windowCount(r),threshold:threshold(r),reminder:r.context?.reminder,
  ...(queueChanged?{queue:messages(id)}:{})
 };
 // Missing optional values must clear previously rendered notices and approvals.
 return {view:'live',job_id:id,live_key:key,status:r.status,event:r.event,
  fields:Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,v??null]))};
}

// During streaming the DB cursor stays put while the preview changes. Avoid
// decrypting a potentially large task body for these same-event refreshes.
export function previewDelta(id:string,live:boolean,q:{event?:number;live_key?:string},known?:{key:string,event:number,live:boolean,at:number}){
 if(!known||!live||!known.live||q.live_key!==known.key||q.event!==known.event||Date.now()-known.at>2000||cancelled(id))return;
 const s=store(),row=s.db.prepare(`SELECT t.write_event,m.value FROM tasks t LEFT JOIN meta m ON m.key='preview:'||t.id
  WHERE t.id=? AND t.phase='running' AND t.seq=?`).get(id,known.event);
 if(!row?.value)return;
 const preview=s.vault.open<string>('preview:'+id+':'+row.write_event,row.value);
 return {view:'live',job_id:id,live_key:known.key,status:'running',event:known.event,fields:{preview_text:preview||null}};
}
