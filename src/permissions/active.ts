import {config} from '../task-policy.js';
import {destination,sitePolicy,siteMessages,siteRestriction} from '../config/site-access.js';
import {checkInstructionReceipts} from '../extensions/runtime.js';
import {fail} from '../core/errors.js';
import type {RecordJob} from '../state.js';
import {scopeConflict} from './assistant.js';

// The workbench project is a local grouping and grant key. Only a trusted
// inbox submission has a filesystem bundle. Never turn this key into a path.
export function projectOf(r:RecordJob):string|undefined{
 return r.job.bundle??r.job.project_id??r.context?.projectId;
}
export function instructionScope(r:RecordJob){
 return {assistant_id:r.assistant_id,project:projectOf(r),provider:r.provider,purpose:'task-instructions'};
}
export function checkExtensions(r:RecordJob){
 const extensions=r.context?.extensions;
 if(extensions?.receipts?.length)checkInstructionReceipts(instructionScope(r),extensions.receipts);
}
export function instructionIssue(r:RecordJob){
 try{checkExtensions(r)}
 catch{return '项目说明已停用、授权过期或版本有变化。待确认或排队时可移除说明副本，已启动的任务请另建会话。'}
}
export function destinationIssue(r:RecordJob){
 const p=config.providers[r.provider];
 if(!p||r.context?.destination&&r.context.destination!==destination(p))return 'site_changed';
 return siteRestriction(sitePolicy(r.provider),r.model);
}
export function siteIssue(r:RecordJob){
 const issue=destinationIssue(r);
 return issue?siteMessages[issue]:undefined;
}
export function activeIssue(r:RecordJob){
 return siteIssue(r)??scopeConflict(r.job,r.provider)??instructionIssue(r);
}
export function requireActive(r:RecordJob){
 const reason=activeIssue(r);
 if(reason)fail(reason);
}
