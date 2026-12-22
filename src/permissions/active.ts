import {legacyChain} from './inherited-access.js';
import {store} from '../storage/database.js';
import {config} from '../task-policy.js';
import {destination,sitePolicy,siteMessages,siteRestriction} from '../config/site-access.js';
import {checkInstructionReceipts} from '../extensions/runtime.js';
import {fail} from '../core/errors.js';
import type {RecordJob} from '../state.js';
import {boundWorkspace,messageWorkspace,workspaceIssue} from './workspaces.js';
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
// An imported task owns an immutable copy. A later change to the directory
// grant can detach that copy, but cannot attach it to a new grant by name.
export function projectAccess(r:RecordJob):{issue?:string,notice?:string}{
 const j=r.job,version=r.context?.workspaceVersion;
 if(r.context?.inheritance&&!r.context.inheritance.lineage&&legacyChain(store(),r).blocked)
  return {issue:'旧版继承任务无法核实来源权限，请重新派单'};
 if(r.context?.projectProposal&&!j.bundle)return {issue:'请先确认 Agent 提议的工作区或绑定其他项目副本'};
 if(!j.bundle||version===undefined)return {};
 const w=boundWorkspace(j.bundle,version);
 if(w)return {issue:workspaceIssue(w,j,config.providers[r.provider])};
 if(r.backend==='codex'&&j.workspace==='isolated-copy'&&j.classification==='approved-copy'&&
    Number.isSafeInteger(version)&&version>0&&/^[a-f0-9]{64}$/.test(r.staged)&&
    !j.fallback&&j.provider===r.provider&&j.approved_providers.length===1&&j.approved_providers[0]===r.provider){
  const project=messageWorkspace(j.bundle,version);
  return {notice:project?'工作区设置已更新。可继续使用原副本，本机文件同步已关闭。':
   '原工作区授权已撤销。可继续使用原副本，本机文件同步已关闭。'};
 }
 return {issue:'项目授权已变化，请核对工作区和任务副本'};
}
export function projectIssue(r:RecordJob){
 const {issue,notice}=projectAccess(r);
 return issue??notice;
}
// New imports, automatic delegation and any further host reads require
// the live grant. An explicit start or follow-up can use a sealed copy.
type Use='copy'|'workspace';
export function activeIssue(r:RecordJob,use:Use='copy'){
 return siteIssue(r)??(use==='workspace'?projectIssue(r):projectAccess(r).issue)??scopeConflict(r.job,r.provider)??instructionIssue(r);
}
export function requireActive(r:RecordJob,use:Use='copy'){
 const reason=activeIssue(r,use);
 if(reason)fail(reason);
}
