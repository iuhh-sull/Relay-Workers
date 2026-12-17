import type {RecordJob} from '../state.js';
import type {Files} from '../policy.js';
import {previousWork,thawWork,type WorkPoint} from '../runtime/progress.js';
import {interruptedExport} from '../artifacts/review.js';

// The source is chosen by the sealed task, never by a path in the browser.
// Older releases retired workPoint before an outstanding command returned.
export function recoverySource(r:RecordJob){
 const c=r.context,t=c?.terminal;
 if(r.backend!=='codex'||r.pid||r.status!=='interrupted'||r.from||r.handoff||r.limit||!c)return;
 const uncertain=!!(t?.uncertain||t?.pending?.length);
 const exported=r.result?.manifest_sha256&&r.result.folder&&!r.result.export_error&&
  (!r.result.count||r.job.output.includes('artifacts'));
 const source=exported&&r.result.partial?'partial':c.workPoint?'checkpoint':c.localPoint?'previous':
  exported?'answer':c.binding&&(uncertain||c.progress||r.interactions||r.result?.partial)?'input':undefined;
 if(!source)return;
 const point:WorkPoint|undefined=source==='checkpoint'?c.workPoint:source==='previous'?c.localPoint:undefined;
 const saved=source==='partial'||source==='answer'?r.result:undefined;
 return {source,uncertain,pending:t?.pending?.length??0,review:uncertain||source!=='checkpoint'||!!r.result?.partial,
  at:point?.at??Date.parse(source==='input'?r.created:r.updated),changed:point?.changed??saved?.count??0,
  excluded:point?.excluded??saved?.excluded};
}
export type RecoverySource=NonNullable<ReturnType<typeof recoverySource>>;
export function openRecovery(r:RecordJob,base:Files,info:RecoverySource){
 switch(info.source){
  case 'checkpoint':return thawWork(r,base);
  case 'previous':return previousWork(r,base);
  case 'partial':case 'answer':
   return {files:interruptedExport(r,base),evidence:(r.result.evidence??[]).slice(-15) as any[]};
  default:return {files:base,evidence:[] as any[]};
 }
}
