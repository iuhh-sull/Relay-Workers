import {verifyPins} from './copy-filter.js';
import {computeInput,checkDelegation} from '../config/compute.js';
import {maxCapacity,validCapacity,standardCapacity} from '../../shared/project-capacity.js';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {z} from 'zod';
import {dataRoot} from '../config/paths.js';
import {assistantId,projectId} from '../config/fields.js';
import {destination} from '../config/site-access.js';
import {fail} from '../core/errors.js';
import {store,type Store} from '../storage/database.js';
import type {Job,Provider} from '../task-policy.js';
import {safeName} from './material.js';
import {access} from './task.js';
import {readProjectSource} from './project-source.js';

export const accessLevels=['read','write','exec'] as const;
export const reviewModes=['auto','commands','confirm'] as const;
export const projectCapacity=z.strictObject({
 files:z.int().min(1).max(maxCapacity.files),file_mib:z.int().min(1).max(maxCapacity.file_mib),
 total_mib:z.int().min(1).max(maxCapacity.total_mib)
}).refine(validCapacity,'单文件上限不能超过总容量');
export const projectOptions={
 persistent_default:z.boolean().optional(),compute:computeInput.optional(),include:z.string().max(131072).optional(),lock_manifest:z.boolean().optional(),
 capacity:projectCapacity.optional(),
 include_skills:z.boolean().optional(),
 trust_instructions:z.boolean().optional(),
 public_search:z.boolean().optional(),
 assistant_id:assistantId,provider:z.string().regex(/^[a-z][a-z0-9_-]{1,30}$/),
 access:z.enum(accessLevels),mode:z.enum(reviewModes),
 notes:z.array(z.string().min(1).max(200)).max(500).default([]),
 ignore:z.string().max(131072).default('')
};
export const workspaceSchema=z.strictObject({
 ...projectOptions,rules_sha256:z.string().regex(/^[0-9a-f]{64}$/).optional(),
 pins:z.array(z.strictObject({file:z.string().max(200),bytes:z.int().nonnegative(),sha256:z.string().regex(/^[0-9a-f]{64}$/)})).max(maxCapacity.files).optional(),bundle:projectId,folder:z.string().min(1).max(2048),
 file_scope:z.array(z.string().min(1).max(200)).min(1).max(maxCapacity.files).optional(),
 identity:z.string().length(64),destination:z.string().length(64),
 continuous_from:z.int().positive().optional(),import_version:z.int().positive().optional(),
 version:z.int().positive(),updated:z.int(),count:z.int().nonnegative(),bytes:z.int().nonnegative()
});
export type Workspace=z.infer<typeof workspaceSchema>;
type Revoked={bundle:string,version:number,revoked:true};
type Item=Workspace|Revoked;
// Older clients do not understand a per-file grant. Show them a tombstone
// instead of a directory they could silently reuse in full.
type Scoped=Revoked&{scoped:Workspace};
export const workspaceDomain='desk:workspace';
const prefix='project-source:';
const key=(s:Store,name:string)=>prefix+s.vault.digest(name.toLowerCase());
function open(s:Store,k:string,v:unknown){
 const record=s.vault.open<Item|Scoped>(k,v);
 return 'scoped' in record?record.scoped:record;
}
export function lookupWorkspace(name:string,s=store()){
 const k=key(s,name);
 const row=s.db.prepare('SELECT value FROM meta WHERE key=?').get(k);
 return row?open(s,k,row.value):undefined;
}
export function workspace(name:string,s=store()){
 const saved=lookupWorkspace(name,s);
 if(saved&&('revoked' in saved||saved.bundle!==name))fail('项目未授权或名称大小写不匹配，请在工作台重新导入');
 return saved;
}
// A task may use an additive edit to the same grant, but not a new
// authorization that happens to reuse the name of a revoked workspace.
export function boundWorkspace(bundle:string,version:number){
 const w=lookupWorkspace(bundle);
 if(!w||'revoked' in w||bundle!==w.bundle||!Number.isSafeInteger(version)||
    version<(w.continuous_from??w.version)||version>w.version)return;
 return w;
}
// The import lifetime spans edits to filters or project defaults. Revoking
// and reusing a name starts a different lifetime, even for the same folder.
function importVersion(w:Workspace,s:Store){
 if(w.import_version!==undefined)return w.import_version;
 if(w.version<3)return 1;
 // Older builds recorded revocations as {ok,bundle,version}. All other
 // workspace writes also returned a file count. Only read local receipts,
 // never the original directory. The next settings save pins this boundary.
 const rows=s.db.prepare('SELECT op,result FROM operations WHERE scope=?').iterate(workspaceDomain);
 let first=1;
 for(const row of rows){
  const entry=s.vault.open<{ok:boolean,bundle:string,version:number,count?:number}>(
   'op:'+workspaceDomain+':'+row.op,row.result);
  if(entry.ok&&entry.bundle===w.bundle&&entry.count===undefined&&entry.version<w.version)
   first=Math.max(first,entry.version+1);
 }
 return first;
}
export function messageWorkspace(bundle:string,version:number,s=store()){
 const w=lookupWorkspace(bundle,s);
 if(!w||'revoked' in w||w.bundle!==bundle||!Number.isSafeInteger(version)||version<1||version>w.version)return;
 if(version<(w.continuous_from??w.version)&&version<importVersion(w,s))return;
 return w;
}
// A detached copy keeps the last applicable tool ceiling. Store only the
// constraint and its import boundary, never filenames or a directory grant.
type ToolScope=Pick<Workspace,'bundle'|'provider'|'assistant_id'|'destination'>;
type CopyLimit=Pick<Workspace,'access'|'mode'>&{before:number};
const scopeKey=(s:Store,w:ToolScope)=>'copy-limit:'+s.vault.digest(
 JSON.stringify([w.bundle,w.provider,w.assistant_id,w.destination]))+':';
const revisionKey=(version:number)=>String(version).padStart(16,'0');
function keepCopyLimit(s:Store,w:Workspace){
 const from=importVersion(w,s);
 if(from>=w.version)return; // No earlier task could have been narrowed.
 // Switching away and back within one import replaces that binding's limit.
 const k=scopeKey(s,w)+revisionKey(from);
 if(w.access==='exec'&&w.mode!=='commands'){
  s.db.prepare('DELETE FROM meta WHERE key=?').run(k);
  return;
 }
 const limit:CopyLimit={before:w.version,access:w.access,mode:w.mode};
 s.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
  .run(k,s.vault.seal(k,limit));
}
export function workspaceToolLimit(scope:ToolScope,version:number,s=store()){
 const latest=messageWorkspace(scope.bundle,version,s);
 if(latest&&latest.provider===scope.provider&&latest.assistant_id===scope.assistant_id&&latest.destination===scope.destination)
  return latest.version===version?undefined:latest;
 // Find the last import that started at or before this task.
 const prefix=scopeKey(s,scope);
 const row=s.db.prepare('SELECT key,value FROM meta WHERE key>=? AND key<=? ORDER BY key DESC LIMIT 1')
  .get(prefix,prefix+revisionKey(version));
 if(!row)return;
 const limit=s.vault.open<CopyLimit>(String(row.key),row.value);
 return version<limit.before?limit:undefined;
}
export function allWorkspaces(s=store()){
 return s.db.prepare("SELECT key,value FROM meta WHERE key GLOB 'project-source:*'").all()
  .map(row=>open(s,String(row.key),row.value)).filter((w):w is Workspace=>!('revoked' in w))
  .sort((a,b)=>b.updated-a.updated);
}
// The MCP inventory is intentionally smaller than the local workbench view.
export function publicWorkspace({bundle,provider,assistant_id,access,mode,count,bytes,version,capacity,compute,public_search,file_scope,lock_manifest,trust_instructions,persistent_default}:Workspace){
 return {bundle,provider,assistant_id,access,mode,compute,lock_manifest,persistent_default,public_search:public_search===true,trust_instructions:trust_instructions===true,
  files_only:!!file_scope,count,bytes,version,capacity:capacity??standardCapacity};
}
export function inboxBundles(){
 const inbox=path.join(dataRoot,'inbox');
 try{
  if(!fs.lstatSync(inbox).isDirectory()||path.relative(fs.realpathSync.native(inbox),inbox))return [];
  return fs.readdirSync(inbox,{withFileTypes:true}).flatMap(entry=>{
   if(!entry.isDirectory()||!projectId.safeParse(entry.name).success)return [];
   try{return [safeName(entry.name)]}catch{return []}
  }).sort();
 }catch{return []}
}
export function registeredBundles(){
 return [...new Set([...inboxBundles(),...allWorkspaces().map(w=>w.bundle)])].sort();
}
export function projectAlias(folder:string){
 const name=path.basename(folder).replace(/[^A-Za-z0-9_-]+/g,'-').replace(/^-+|-+$/g,'').slice(0,52);
 const suffix=createHash('sha256').update(folder).digest('hex').slice(0,8);
 try{if(name)return safeName(name)+'-'+suffix}catch{/* Use a neutral alias for private names. */}
 return 'project-'+suffix;
}
// Called only within the authorization transaction in the local workbench.
// Keep a version tombstone so earlier launch tickets cannot be reused.
export function writeWorkspace(s:Store,item:Item,expected:number){
 const {bundle}=item;
 safeName(bundle);
 const prior=lookupWorkspace(bundle,s);
 if((prior?.version??0)!==expected||item.version!==expected+1||prior&&prior.bundle!==bundle)
  fail('项目设置已变化，请刷新后再试');
 if(!('revoked' in item)){
  if(inboxBundles().some(name=>name.toLowerCase()===bundle.toLowerCase()))fail('名称已用于固定副本，请换一个项目名');
  if(prior&&!('revoked' in prior)&&(item.folder!==prior.folder||item.identity!==prior.identity))
   fail('该项目名已绑定其他目录，请改用新名称或先移除原授权');
  item={...item,import_version:prior&&!('revoked' in prior)?importVersion(prior,s):item.version};
 }
 if(prior&&!('revoked' in prior)&&!('revoked' in item)){
  // Enabling automatic inclusion is additive for the same folder and scope.
  // Turning it off invalidates the directory grant, including pending syncs.
  const trusted=item.trust_instructions;
  const grant=(w:Workspace)=>JSON.stringify([w.identity,w.destination,w.provider,w.assistant_id,
   w.mode,w.access,w.ignore,w.include,w.rules_sha256,w.pins,!!w.compute?.workspace_cli,
   w.compute?.readonly_http_hosts?.length?[...w.compute.readonly_http_hosts].sort():null,
   !!w.public_search,w.file_scope,
   trusted?null:[w.notes,!!w.include_skills,!!w.trust_instructions]]);
  const noReduction=accessLevels.indexOf(prior.access)<=accessLevels.indexOf(item.access)&&
   (prior.mode===item.mode||item.mode==='auto')&&(!prior.public_search||item.public_search);
  if(noReduction&&grant({...prior,access:item.access,mode:item.mode,public_search:item.public_search})===grant(item))
   item={...item,continuous_from:prior.continuous_from??prior.version};
 }
 if(prior&&!('revoked' in prior)&&('revoked' in item||prior.provider!==item.provider||
    prior.assistant_id!==item.assistant_id||prior.destination!==item.destination))keepCopyLimit(s,prior);
 const k=key(s,bundle);
 const record:Item|Scoped=!('revoked' in item)&&(item.file_scope||item.include||item.compute||item.lock_manifest)?
  {bundle,version:item.version,revoked:true,scoped:item}:item;
 s.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
  .run(k,s.vault.seal(k,record));
}
export function fileScopeIssue(scope:Workspace['file_scope'],selection:Job['selected_files']){
 if(!scope)return;
 const allowed=new Set(scope);
 if(!selection?.length||selection.some(item=>!allowed.has(item.file)))
  return '文件超出工作区授权清单，请在项目设置中核对指定文件';
}
export function workspaceIssue(w:Workspace,j:Job,provider?:Provider){
 if(!provider||provider.backend!=='codex'||destination(provider)!==w.destination||
    j.provider!==w.provider||j.approved_providers.length!==1||j.approved_providers[0]!==w.provider||
    j.fallback||j.classification!=='approved-copy'||j.workspace!=='isolated-copy'||
    (j.assistant_id??'default')!==w.assistant_id)return '项目仅授权给选定的助手和站点，不允许跨站接力';
 if(j.network!=='disabled'&&(j.network!=='public-search'||w.public_search!==true))
  return '工作区未授权公开搜索，请在项目设置中开启';
 const level=access(j);
 if(!level||accessLevels.indexOf(level)>accessLevels.indexOf(w.access))return '任务超出项目权限，请在工作台调整项目设置';
 if(w.mode==='commands'&&level==='exec'&&!j.command_review)return '此项目执行命令前需核对，请启用 command_review';
 return fileScopeIssue(w.file_scope,j.selected_files);
}
// New jobs and incremental syncs must use the same saved import policy.
export function projectSourceOptions(w:Workspace){
 return {excludePrivate:true,workspace_cli:w.access==='exec'&&w.mode!=='commands'&&!!w.compute?.workspace_cli,expectedIdentity:w.identity,include:w.include,rules_sha256:w.rules_sha256,notes:w.notes,ignore:w.ignore,capacity:w.capacity,
  include_skills:w.include_skills??false,trust_instructions:w.trust_instructions};
}
// A zero count is issued only when the user authorizes an empty folder.
export function emptyProjectGrant(w:Workspace,j:Job){
 const level=access(j);
 return w.count===0&&!w.file_scope&&!w.lock_manifest&&!w.pins&&!j.selected_files&&(level==='write'||level==='exec');
}
export function projectFiles(w:Workspace,j:Job,provider?:Provider,forReview=false){
 const issue=workspaceIssue(w,j,provider);
 if(issue)fail(issue);
 if(j.compute)checkDelegation(j.compute,w.compute);
 const {files,empty_folder}=readProjectSource(w.folder,{...projectSourceOptions(w),selected:j.selected_files,excludePrivate:!forReview});
 verifyPins(w.pins,files,!!j.selected_files);
 if(!files.size&&!(empty_folder&&emptyProjectGrant(w,j)))fail('未找到可交付的项目文件，请检查忽略规则或在工作台重新导入');
 return files;
}

export function projectTools(level:Workspace['access'],mode:Workspace['mode'],search=false){
 const tools:Job['tools']=['filesystem'];
 if(level==='exec')tools.push('shell');
 if(search)tools.push('research');
 return {tools,network:search?'public-search' as const:'disabled' as const,
  file_access:level==='exec'?undefined:level,command_review:level==='exec'&&mode==='commands'||undefined};
}
