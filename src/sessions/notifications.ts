import type {RecordJob} from '../state.js';
import type {Fact} from './facts.js';

const kinds=[
 'task.created','task.progress','tool.started','tool.finished','tool.failed','tool.uncertain',
 'answer.ready','approval.required','approval.denied','recovery.wait','recovery.503',
 'recovery.retry','recovery.restored','recovery.interrupted','compact.started','compact.completed',
 'compact.failed','compact.uncertain','session.handoff','control.acquired','control.released',
 'files.changed','tests.recorded','tests.passed','tests.failed','usage.updated','usage.warning',
 'resource.released'
] as const;
type Kind=typeof kinds[number];
export type Notice={kind:Kind,count?:number};

// Explicit projection, never copy message, command, error, tool, or file data.
export function publicNotices(value:unknown):Notice[]{
 if(!Array.isArray(value))return [];
 return value.filter(n=>kinds.includes(n?.kind)).map(n=>({
  kind:n.kind,...(Number.isSafeInteger(n.count)&&n.count>0?{count:n.count}:{})
 }));
}

export function eventNotices(kind:string,phase:string,detail:object,extra:Notice[]){
 const notes=[...extra];
 if(kind==='task.created')notes.push({kind:'task.created'});
 if(phase==='awaiting_confirmation'&&(kind==='task.created'||
    kind==='task.updated'&&'scheduled' in detail&&detail.scheduled===true))
  notes.push({kind:'approval.required'});
 if(kind==='task.sleeping')notes.push({kind:'resource.released'});
 if(kind==='transfer.approved')notes.push({kind:'session.handoff'});
 if(kind==='transfer.rejected')notes.push({kind:'approval.denied'});
 if(kind==='worker_verify'||kind==='worker_review'){
  notes.push({kind:'tests.recorded'});
  if(kind==='worker_verify'){
   if('tests_passed' in detail&&detail.tests_passed===true)notes.push({kind:'tests.passed'});
   else if('tests_failed' in detail&&typeof detail.tests_failed==='number'&&detail.tests_failed>0)
    notes.push({kind:'tests.failed',count:detail.tests_failed});
  }
 }
 if(!notes.length&&['task.updated','task.rebuilding','schedule.requeued'].includes(kind))
  notes.push({kind:'task.progress'});
 return notes;
}

function complete(r:RecordJob){
 return ['answered','completed','sleeping'].includes(r.status)&&!!r.result?.answer&&
  !r.result.partial&&!r.result.export_error;
}
function approval(r:RecordJob){
 return r.status==='awaiting_confirmation'||!!r.context?.approval||!!r.context?.terminal?.approval;
}
function exhausted(r:RecordJob){
 return !!r.job.token_budget&&r.meter.used>=r.job.token_budget||
  !!r.job.max_turns&&r.meter.turns>=r.job.max_turns;
}

// Derive changes while both versions and the execution receipts still belong to
// the same transaction. A model tool request alone proves no local execution.
export function taskNotices(prior:RecordJob,next:RecordJob,facts:Fact[]):Notice[]{
 const notes:Notice[]=[];
 const add=(kind:Kind,count?:number)=>{
  if(!notes.some(n=>n.kind===kind))notes.push(count?{kind,count}:{kind});
 };
 const before=prior.context,after=next.context;
 if(!approval(prior)&&approval(next))add('approval.required');
 if(prior.status==='awaiting_confirmation'&&next.status==='cancelled')add('approval.denied');
 if(!!before?.terminal?.controlled!==!!after?.terminal?.controlled)
  add(after?.terminal?.controlled?'control.acquired':'control.released');
 if((next.generation??0)>(prior.generation??0)||next.handoff&&prior.handoff?.id!==next.handoff.id)
  add('session.handoff');
 if(prior.pid&&!next.pid)add('resource.released');
 if(next.status==='interrupted'&&prior.status!==next.status)add('recovery.interrupted');
 const native=after?.nativeCompact;
 if(native&&(native.boundary!==before?.nativeCompact?.boundary||native.state!==before?.nativeCompact?.state)){
  if(native.state==='confirmed')add('compact.completed');
  if(native.state==='failed')add('compact.failed');
 }
 const compact=after?.compact;
 if(compact&&(compact.op!==before?.compact?.op||compact.state!==before?.compact?.state)){
  if(compact.state==='running')add('compact.started');
  if(compact.state==='completed')add('compact.completed');
  if(compact.state==='failed')add('compact.failed');
  if(compact.state==='uncertain')add('compact.uncertain');
 }
 for(const {kind,data} of facts){
  if(!data||typeof data!=='object')continue;
  if(kind==='approval'&&'code' in data&&data.code==='operation_denied')add('approval.denied');
  if(kind!=='execution'||!('execution_id' in data)||!data.execution_id||!('state' in data))continue;
  if(data.state==='uncertain'||'uncertain' in data&&data.uncertain===true)add('tool.uncertain');
  else if(data.state==='started')add('tool.started');
  else if(data.state==='finished')add('tool.finished');
  else if(data.state==='failed')add('tool.failed');
 }
 if(next.status==='interrupted'&&prior.status!==next.status&&after?.terminal?.uncertain)add('tool.uncertain');
 if(complete(next)&&(!complete(prior)||next.reply!==prior.reply))add('answer.ready');
 const files=next.result?.count;
 if(Number.isSafeInteger(files)&&files>0&&(next.reply!==prior.reply||
    next.result?.manifest_sha256!==prior.result?.manifest_sha256||files!==prior.result?.count))
  add('files.changed',files);
 if(next.retry&&(next.retry.attempt!==prior.retry?.attempt||next.retry.nextAt!==prior.retry.nextAt||
    next.retry.reason!==prior.retry.reason)){
  add('recovery.wait');
  if('window' in next.retry&&Array.isArray(next.retry.window)&&next.retry.window.length)add('usage.warning');
 }
 if((next.meter.retries??0)>(prior.meter.retries??0))add('recovery.retry');
 const attempts=(next.timing?.attempts??0)-(prior.timing?.attempts??0);
 if(attempts>0&&next.timing){
  for(const sample of next.timing.recent.slice(-attempts)){
   if(sample.status===503)add('recovery.503');
   if(sample.outcome==='complete'&&(sample.attempt>1||sample.resumed))add('recovery.restored');
   if(sample.category==='quota'||sample.category==='group'||sample.category==='rate')add('usage.warning');
  }
 }
 if(Object.entries(next.meter).some(([k,v])=>typeof v==='number'&&v!==prior.meter[k as keyof RecordJob['meter']]))
  add('usage.updated');
 if(!prior.limit&&next.limit||!before?.reminder&&after?.reminder||!exhausted(prior)&&exhausted(next))
  add('usage.warning');
 return notes;
}
