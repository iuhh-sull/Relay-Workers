import {equalContent} from '../permissions/file-content.js';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {followupCopy} from '../artifacts/review.js';
import {config,fail,jobInput,validate,type Files} from '../policy.js';
import {access,readCheckpoint,snapshot,type RecordJob} from '../state.js';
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
export function matchWorkspace(expected:Files,actual:Files){
 if(actual.excluded||actual.size!==expected.size||[...actual].some(([key,b])=>!equalContent(expected.get(key),b)))
  fail('工作副本与已保存成果不一致，保留环境待核对')
}
export function wakePlan(r:RecordJob,revision:number,message:string){
 const c=r.context;
 if(r.backend!=='codex'||config.providers[r.provider]?.backend!=='codex'||!r.job.approved_providers.includes(r.provider)||
  !c?.restorable||c.binding!==bindingFingerprint(r)||r.pid||r.revision!==revision||r.status!=='answered'||!r.result?.answer||r.result.partial||
  r.retry||!canRollover({...r,context:{...c,stalls:0}})||c.deadline&&Date.now()>=c.deadline)
  fail('当前任务不可从检查点恢复');
 validate(jobInput.parse(r.job));
 requireActive(r);
 const cp=readCheckpoint(r.id)?.record;
 if(!cp||cp.id!==r.id||cp.reply!==r.reply||cp.revision!==revision||cp.generation!==r.generation||
    cp.provider!==r.provider||cp.model!==r.model||cp.staged!==r.staged||!isDeepStrictEqual(cp.job,r.job)||
    !isDeepStrictEqual(cp.result,r.result)||!isDeepStrictEqual(cp.meter,r.meter)||
    cp.interactions!==r.interactions||!cp.context?.restorable||cp.context.binding!==c.binding||
    cp.context.deadline!==c.deadline||cp.context.configVersion!==c.configVersion)
  fail('未找到与当前任务匹配的安全检查点');
 const files=verifiedCopy(r);
 const prompt=handoffPrompt(n=>handoffText(r,n),[{role:'user',content:message}],[]);
 return {files,prompt,message}
}
