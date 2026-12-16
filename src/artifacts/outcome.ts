import {createHash} from 'node:crypto';
import {store} from '../storage/database.js';
import type {RecordJob} from '../state.js';

// Decisions live in the event stream, not in the live CLI's mutable task
// record. A later reply, including an identical answer, needs a new decision.
export function answerKey(r:RecordJob){
 if(!r.event||!r.result?.answer||r.result.partial||r.result.export_error||
    !['answered','completed','sleeping'].includes(r.status))return;
 return createHash('sha256').update(JSON.stringify([r.id,r.staged,r.context?.included,r.reply??0,
  r.provider,r.model,r.result.answer,r.result.manifest_sha256,r.result.patch_sha256,
  r.result.tests_sha256,r.result.excluded])).digest('hex');
}

type Stamp={event:number,at:string,reply:number,answer_key:string};
type Decision=Stamp&{decision:'accepted'|'changes_requested',proof:string};
type Check=Stamp&{verified:boolean,tests_passed:boolean,digest:string};
function latest<T extends Stamp>(r:RecordJob,kind:string):T|undefined{
 const key=answerKey(r);
 if(!key)return;
 const s=store();
 const row=s.db.prepare('SELECT seq,body FROM events WHERE job=? AND kind=? AND seq<=? ORDER BY seq DESC LIMIT 1')
  .get(r.id,kind,r.event!);
 if(!row)return;
 const entry=s.vault.open<T>('event:'+r.id+':'+row.seq,row.body);
 if(entry.event===row.seq&&entry.answer_key===key)return entry;
}
export function decisionFor(r:RecordJob){
 const d=latest<Decision>(r,'artifact.decision');
 if(d)return {decision:d.decision,event:d.event,reply:d.reply,at:d.at,proof:d.proof};
}
export function checkFor(r:RecordJob){
 const v=latest<Check>(r,'worker_verify');
 if(v)return {event:v.event,at:v.at,digest:v.digest,verified:v.verified,tests_passed:v.tests_passed};
}
