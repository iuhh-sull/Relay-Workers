import {estimateTokenCount} from 'tokenx';
import {rehearsal} from '../core/variant.js';
import {siteMessages,siteRestriction} from '../config/site-access.js';
import {readBudgetAt} from '../config/budget.js';
import {state,fail} from '../policy.js';
import {reserve,settle,withdraw,inspect} from './window.js';

export type Attempt={kind:'models'|'title'|'responses'|'sdk'|'sdk_title',estimate:number|null};

// This only estimates model-visible input. No rounding or guessed cost is
// applied to the provider's eventual total. Never send input to a tokenizer.
export function attemptFor(kind:Attempt['kind'],payload:any):Attempt{
 if(kind==='models')return {kind,estimate:0};
 const fields=[payload.instructions,payload.input,payload.tools,payload.text,payload.prompt]
  .filter(item=>item!=null);
 const estimate=fields.length?estimateTokenCount(JSON.stringify(fields)):null;
 return {kind,estimate};
}

function policy(id:string){
 const budget=readBudgetAt(state);
 if(!budget)fail('调度配置无效，请核对 scheduler.json');
 return budget.sites?.[id]??{};
}
function requirePolicy(id:string,attempt:Attempt,model?:string){
 const p=policy(id);
 const reason=siteRestriction(p,model);
 if(reason)fail(siteMessages[reason]);
 // Only the model directory can omit a model on a restricted site.
 if(p.models&&attempt.kind!=='models'&&!model)fail(siteMessages.site_model);
 return p;
}
export const accounting={
 requirePolicy,
 reserve(id:string,attempt:Attempt,now:number,model?:string){
  return reserve(id,requirePolicy(id,attempt,model),now,attempt.estimate,attempt.kind)
 },
 settle,withdraw
};
export const windowUsage=(id:string,now=Date.now())=>inspect(id,policy(id),now);

// A broken local file shouldn't hide the existing task history.
export function displayedUsage(id:string,now=Date.now()){
 if(rehearsal)return;
 try{return windowUsage(id,now)}
 catch{return {unavailable:true,reason:'请检查本地调度配置和用量记录'}}
}
