import fs from 'node:fs';
import path from 'node:path';
import {answerKey,checkFor,decisionFor} from '../artifacts/outcome.js';
import {fail} from '../core/errors.js';
import {cancelled,dir} from '../sessions/events.js';
import {current} from '../sessions/records.js';
import {store} from '../storage/database.js';
import {purged} from '../storage/history.js';
import type {RecordJob} from '../state.js';
import type {Plan} from './plan.js';

type WaitingJob=RecordJob & {schedule?:Plan};
const load=(id:string)=>current(store(),id);

// Dependencies control admission only. No task, prompt, evidence or file is
// copied into the next job. The stable answer key includes its reply number.
export function prerequisites(plan:Plan,get:(id:string)=>RecordJob=load){
 return plan.depends_on.map(id=>{
  if(get===load&&purged(store(),id))return {id,status:'deleted',reply:0,reason:'dependency_failed',receipt:undefined,key:undefined};
  const r=get(id),stopped=cancelled(id)||['cancelled','closed','failed'].includes(r.status);
  const key=stopped?undefined:answerKey(r);
  const check=key&&plan.requirement==='verified'?checkFor(r):undefined;
  const decision=key&&plan.requirement==='accepted'?decisionFor(r):undefined;
  const reason=stopped?'dependency_failed':!key?'dependency':
   plan.requirement==='verified'&&!check?.verified?'dependency_verified':
   plan.requirement==='accepted'&&decision?.decision!=='accepted'?'dependency_accepted':undefined;
  const receipt=check?.event??decision?.event;
  const isPaused=fs.existsSync(path.join(dir(id),'pause'));
  const isStuck=isPaused&&r.context?.stuck?.level==='pause';
  return {id,status:r.status,reply:r.reply??0,reason,receipt,key,...(isPaused?{paused:true}:{}),...(isStuck?{stuck:true}:{})};
 });
}

export function approvalBasis(rows:ReturnType<typeof prerequisites>){
 return rows.map(({id,key,receipt})=>[id,key,receipt]);
}

export function changedRequirement(r:WaitingJob,rows?:ReturnType<typeof prerequisites>){
 if(r.status!=='awaiting_confirmation'||!r.schedule?.requirement)return false;
 const actual=rows??prerequisites(r.schedule);
 return !actual.length||actual.some(row=>row.reason)||
  JSON.stringify(r.context?.approvalBasis)!==JSON.stringify(approvalBasis(actual));
}

export function requirePrerequisites(r:WaitingJob){
 if(changedRequirement(r))fail('前置任务的答复或核验依据已变化，请在调度队列重新核对');
}

export function dependencySummary(r:WaitingJob){
 const plan=r.schedule;
 if(!plan?.depends_on?.length)return;
 const rows=prerequisites(plan);
 return {requirement:plan.requirement??'answered',changed:changedRequirement(r,rows),
  items:rows.map(({key,...entry})=>entry)};
}
