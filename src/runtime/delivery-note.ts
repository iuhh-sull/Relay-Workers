import type {RecordJob} from '../state.js';
import {afterSave} from '../extensions/builtins.js';
import {cancelled} from '../sessions/events.js';
import {projectOf} from '../permissions/active.js';
import {scopeConflict} from '../permissions/assistant.js';

// This hook is advisory. Never let a failed check discard or downgrade an
// answer. The hook receives only four scalar values, never the file map.
export async function deliveryNote(r:RecordJob){
 const project=projectOf(r);
 if(!project||!r.result||r.result.partial||r.result.export_error||!r.result.answer)return;
 try{
  if(cancelled(r.id)||scopeConflict(r.job,r.provider))return;
  const result=await afterSave({assistant_id:r.assistant_id??'default',provider:r.provider,project},{files:r.result.count??0,skipped:r.result.patchSkipped??0,
   exclusions:!!r.result.excluded,test_exit_zero:r.result.verified_exit_zero===true});
  if(result)r.result.delivery_note=result;
 }catch{r.result.delivery_note={ok:false,reason:'本机回收提醒不可用，答复仍已保存'}}
}
