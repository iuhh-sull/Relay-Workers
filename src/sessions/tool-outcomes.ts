import type {Store} from '../storage/database.js';
import type {ToolOutcome} from '../../shared/tool-activity.js';

// Small encrypted projection of journal events, keyed by the exact call.
// Reading a page never scans or decrypts the raw execution output.
const key=(s:Store,job:string,id:string)=>'tool-outcome:'+job+':'+s.vault.digest(id);
export function outcome(s:Store,job:string,id:string){
 const k=key(s,job,id),item=s.db.prepare('SELECT value FROM meta WHERE key=?').get(k);
 return item?s.vault.open<ToolOutcome>(k,item.value):undefined;
}
export function recordOutcome(s:Store,job:string,data:any,linked?:string){
 const skipped=data?.state==='not_started'&&Array.isArray(data.call_ids);
 const ids=skipped?data.call_ids:[linked??data?.call_id];
 for(const id of ids){
  if(typeof id!=='string'||!id)continue;
  const k=key(s,job,id),next:ToolOutcome=outcome(s,job,id)??{};
  if(skipped)next.skipped=true;
  else if(!linked){
   next.received=true;
   const header=Array.isArray(data.output)?data.output[0]?.text:data.output;
   if(typeof header==='string'&&/^Script failed\r?\nWall time:? [\d.]+ seconds?\r?\nOutput:/.test(header))
    next.failed ||= 1;
  }
  else if(data.state==='resolved'){
   const preview=next.resolved??={counts:[],steps:[]};
   const step=data.preview.steps[0];
   const count=preview.counts.find(x=>x.name===step.name);
   if(count)count.count++;
   else preview.counts.push({name:step.name,count:1});
   if(preview.steps.length===24)preview.steps.pop();
   preview.steps.push(step);
   if(data.preview.denied)preview.denied=data.preview.denied;
  }
  else if(data.state==='started')next.started=(next.started??0)+1;
  else if(data.state==='failed'||data.state==='finished'){
   next.finished=(next.finished??0)+1;
   if(data.state==='failed'||data.timeout||data.interrupted||data.code!=null&&data.code!==0)
    next.failed=(next.failed??0)+1;
   if(Number.isInteger(data.code)&&!next.code)next.code=data.code;
   if(data.timeout)next.timeout=true;
   if(data.interrupted)next.interrupted=true;
   if(data.uncertain)next.uncertain=true;
   if(data.duration_ms!=null)next.duration_ms=(next.duration_ms??0)+data.duration_ms;
  }else continue;
  s.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run(k,s.vault.seal(k,next));
 }
}
