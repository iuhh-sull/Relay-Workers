import {config} from '../task-policy.js';
import {destination,sitePolicy,siteMessages,siteRestriction} from '../config/site-access.js';
import {checkInstructionReceipts} from '../extensions/runtime.js';
import {fail} from '../core/errors.js';
import type {RecordJob} from '../state.js';
import {lookupWorkspace,workspaceIssue} from './workspaces.js';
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
export function projectIssue(r:RecordJob){
 if(r.context?.projectProposal&&!r.job.bundle)return '请先确认 Agent 提议的工作区或绑定其他项目副本';
 if(!r.job.bundle||r.context?.workspaceVersion===undefined)return;
 const w=lookupWorkspace(r.job.bundle);
 if(!w||'revoked' in w||r.context.workspaceVersion<(w.continuous_from??w.version)||r.context.workspaceVersion>w.version)return '项目授权已移除或更改，请使用最新设置重新派单';
 return workspaceIssue(w,r.job,config.providers[r.provider]);
}
export function activeIssue(r:RecordJob){
 return siteIssue(r)??projectIssue(r)??scopeConflict(r.job,r.provider)??instructionIssue(r);
}
export function requireActive(r:RecordJob){
 const reason=activeIssue(r);
 if(reason)fail(reason);
}
