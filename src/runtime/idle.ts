import {equalContent} from '../permissions/file-content.js';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {followupCopy} from '../artifacts/review.js';
import {config,fail,jobInput,validate,type Files} from '../policy.js';
import {access,read,readCheckpoint,snapshot,type RecordJob} from '../state.js';
import {deskIO,hasDeskIO,type VerifiedDelta} from './desk-io.js';
import {applyChanges} from './copy-io.js';
import {canRollover,handoffText} from '../context/index.js';
import {handoffPrompt} from './execution.js';
import {requireActive} from '../permissions/active.js';

export function bindingFingerprint(r:RecordJob){
 return createHash('sha256').update(JSON.stringify([r.provider,config.providers[r.provider]?.baseURL,
  r.model,r.job.effort,r.job.role,config.roles?.[r.job.role]])).digest('hex')
}
export function verifiedCopy(r:RecordJob){
 return access(r.job)?followupCopy(r):snapshot(r)
}
// A live PTY already owns its authenticated baseline. Reuse it at sleep,
// and read only the packed snapshot index when waking. The worker checks
// the complete artifact manifest against the original snapshot in both cases.
export async function verifySessionCopy(r:RecordJob,base:Files){
 if(!hasDeskIO()||!access(r.job))return verifiedCopy(r);
 const {id,revision,staged,event}=r;
 if(!event)fail('任务版本冲突，请刷新');
 const delta=await deskIO<VerifiedDelta>({op:'verify',ref:{id,revision,staged},event});
 const latest=read(id);
 if(latest.event!==event||latest.status!==r.status||latest.revision!==revision||latest.staged!==staged)
  fail('任务版本冲突，请刷新');
 requireActive(latest);
 const files=applyChanges(base,delta);
 if(delta.report)files.copy_report=delta.report;
 return files;
}
export function matchWorkspace(expected:Files,actual:Files){
 if(actual.excluded||actual.size!==expected.size||[...actual].some(([key,b])=>!equalContent(expected.get(key),b)))
  fail('工作副本与已保存成果不一致，保留环境待核对')
}
function wakeInput(r:RecordJob,revision:number,message:string){
 const c=r.context;
 if(r.backend!=='codex'||config.providers[r.provider]?.backend!=='codex'||!r.job.approved_providers.includes(r.provider)||
  !c?.restorable||c.binding!==bindingFingerprint(r)||r.pid||r.revision!==revision||r.status!=='answered'||!r.result?.answer||r.result.partial||
  r.retry||!canRollover({...r,context:{...c,stalls:0}})||c.deadline&&Date.now()>=c.deadline)
  fail('当前任务不可从检查点恢复');
 validate(jobInput.parse(r.job));
 requireActive(r);
 const cp=readCheckpoint(r.id)?.record;
 if(!cp||cp.id!==r.id||cp.reply!==r.reply||cp.revision!==revision||cp.generation!==r.generation||
    cp.provider!==r.provider||cp.model!==r.model||cp.staged!==r.staged||!isDeepStrictEqual(cp.job,r.job)||!isDeepStrictEqual(cp.compute,r.compute)||
    !isDeepStrictEqual(cp.result,r.result)||!isDeepStrictEqual(cp.meter,r.meter)||
    !isDeepStrictEqual(cp.context?.workspaceLayers,c.workspaceLayers)||cp.interactions!==r.interactions||!cp.context?.restorable||cp.context.binding!==c.binding||
    cp.context.deadline!==c.deadline||cp.context.configVersion!==c.configVersion)
  fail('未找到与当前任务匹配的安全检查点');
 const prompt=handoffPrompt(n=>handoffText(r,n),[{role:'user',content:message}],[]);
 return {prompt,message}
}
export function wakePlan(r:RecordJob,revision:number,message:string){
 return {...wakeInput(r,revision,message),files:verifiedCopy(r)}
}
export async function prepareWake(r:RecordJob,revision:number,message:string){
 if(!hasDeskIO()||!access(r.job))return wakePlan(r,revision,message);
 const plan=wakeInput(r,revision,message);
 const base=snapshot(r,{lazy:true});
 const files=await verifySessionCopy(r,base);
 if(r.context?.deadline&&Date.now()>=r.context.deadline)fail('当前任务不可从检查点恢复');
 return {...plan,base,files};
}
