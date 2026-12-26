import {computeInput} from './config/compute.js';
import {equalContent} from './permissions/file-content.js';
import {safeName,checkText} from './permissions/material.js';
import {projectFiles,workspace} from './permissions/workspaces.js';
import {readBundle,textFile,type Files} from './permissions/bundle.js';
export {textFile,type Files};
export {safeName,checkText};
import {redact,hasCredential} from './privacy.js';
import {effortSchema,modelSchema} from './config/fields.js';
import {cliOptions,continuity} from './config/runtime.js';
import {assistantId,projectId} from './config/fields.js';
import {validLegacy} from './config/legacy-sites.js';
export {effortSchema};
import fs from 'node:fs';
import path from 'node:path';
import {state,root,dataRoot} from './config/paths.js';
import {fail,reason,WorkerError} from './core/errors.js';
import {rehearsal} from './core/variant.js';
export {state,root};
export * from './core/errors.js';
import {z} from 'zod';
import {createTwoFilesPatch} from 'diff';
import {createHash} from 'node:crypto';

const profiles=z.object({
 providers:z.record(z.string().regex(/^[a-z][a-z0-9_-]{1,30}$/),z.object({
  baseURL:z.string().url(),secret:z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/),model:z.string().min(1),backend:z.enum(["codex","sdk"]).default("codex"),
  remaining:z.number().nonnegative().optional(),effort:effortSchema.optional()
 }).strict()),roles:z.record(z.string(),z.string().min(1).max(1500))
}).strict();
const settings=path.join(state,'profiles.json');
const template=path.join(root,'profiles.json');
type Profiles=z.infer<typeof profiles>;
export type Provider=Profiles['providers'][string]&{registered?:true,endpoint_scope?:'public'|'loopback',auth_mode?:'vault'|'none',
 upstream_gateway?:boolean,strict_destination?:boolean,manual_model?:boolean,relay_default?:boolean,magpie_autostart?:boolean};
export let profileIssue:string|undefined;
function loadProfiles():Profiles{
 try{
  const config=profiles.parse(JSON.parse(fs.readFileSync(!rehearsal&&fs.existsSync(settings)?settings:template,'utf8')));
  if(rehearsal){
   const {xingchi}=config.providers;
   if(!xingchi||xingchi.backend!=='codex')fail('演练包配置不完整');
   config.providers={xingchi};
  }
  const slots=new Set<string>();
  for(const [id,p] of Object.entries(config.providers)){
   const url=new URL(p.baseURL);
   if(!validLegacy(id,p.baseURL,p.secret,p.backend)||slots.has(p.secret)||
      (url.protocol!=='https:'&&!(url.protocol==='http:'&&['127.0.0.1','[::1]'].includes(url.hostname)))||
      url.username||url.password||url.search||url.hash||p.baseURL.endsWith('/'))
    fail('供应商地址或凭据绑定不合规');
   slots.add(p.secret);
  }
  return config;
 }catch(error){
  if(rehearsal)throw error;
  const source=fs.existsSync(settings)?'本机':'安装包';
  const problem=error instanceof SyntaxError?'JSON 语法错误':reason(error);
  profileIssue=source+' profiles.json 未加载 · '+problem+'。请修复后重启工作台与 MCP。';
  // A malformed override must not silently route to a provider in the template.
  return {providers:{},roles:{}};
 }
}
export const config:{providers:Record<string,Provider>,roles:Profiles['roles']}=loadProfiles();
export const toolNames=['filesystem','shell','python','gcc','testing','data','media','graphics','docs','dev','research','optimization'] as const;
export const jobInput=z.object({
 compute:computeInput.optional(),assistant_id:assistantId.optional(),task:z.string().min(1).max(16000),role:z.string().default('general'),provider:z.string().default('auto'),
 model:modelSchema.optional(),effort:effortSchema.optional(),
 config_version:z.int().nonnegative().optional(),project_id:projectId.optional(),project_version:z.int().nonnegative().optional(),cli:cliOptions.optional(),
 classification:z.enum(['public','sanitized','approved-copy']),approved_providers:z.array(z.string()).min(1).max(8),
 workspace:z.enum(['text','isolated-copy']).default('text'),bundle:projectId.optional(),
 file_access:z.enum(['read','write']).optional(),
 selected_files:z.array(z.strictObject({file:z.string().min(1).max(200),sha256:z.string().regex(/^[a-f0-9]{64}$/).optional()})).min(1).max(20000).optional(),
 tools:z.array(z.enum(toolNames)).max(13).default([]),network:z.enum(['disabled','public-search']).default('disabled'),
 timeout:z.number().int().min(0).max(604800).default(0),max_turns:z.number().int().min(0).max(100000).default(0),
 max_tokens:z.number().int().min(64).max(1000000).optional(),token_budget:z.number().int().min(0).max(1000000000).default(0),
 token_reservation:z.int().min(0).max(1000000000).optional(),
 output:z.array(z.enum(['patch','artifacts','test_report'])).default(['patch','artifacts','test_report']),
 command_review:z.boolean().optional(),continuity:continuity.optional(),stream:z.boolean().default(false),fallback:z.boolean().default(false),
 persistent:z.union([z.boolean(),z.strictObject({
  stages:z.array(z.string().trim().min(1).max(6000)).max(50).optional(),
  max_advances:z.int().min(1).max(500).optional()
 })]).optional()
}).strict();
export type Job=z.infer<typeof jobInput>;
export type JobPolicyIssue={
 path:string,fields:string[],code:'missing'|'conflict'|'unsupported',constraint:string,allowed:string[]
};
export class JobPolicyError extends WorkerError{
 readonly issues:JobPolicyIssue[];
 constructor(issues:JobPolicyIssue[]){
  super(issues.map(i=>i.constraint).join('；'));
  this.name='JobPolicyError';
  this.issues=issues;
 }
}
export function clean(s:string){return redact(s)}
export function validate(j:Job){
 if(profileIssue)fail(profileIssue);
 if(j.persistent){
  if(j.workspace!=='isolated-copy'||j.fallback||j.approved_providers.length!==1)
   fail('持久任务需单站点隔离副本，建议用 worker_run 和已授权的工作区');
  if(typeof j.persistent==='object')for(const stage of j.persistent.stages??[]){
   checkText(stage);
   if(/[\x00-\x08\x0b-\x1f\x7f]/.test(stage))fail('阶段要求包含不可发送的字符');
  }
 }
 if(j.project_id)checkText(j.project_id);
 if(j.project_id&&j.bundle&&j.project_id!==j.bundle)fail('项目编号与已选材料包不一致');
 if(j.project_version!==undefined&&!j.project_id&&!j.bundle)fail('请先指定项目编号再校验项目版本');
 checkText(j.task);if(j.model)checkText(j.model);if(j.task.includes("\0"))fail("非法任务内容");
 if(!Object.hasOwn(config.roles,j.role)||j.approved_providers.some(id=>!Object.hasOwn(config.providers,id))|| (j.provider!=='auto'&&!j.approved_providers.includes(j.provider)))fail('角色或站点未获授权');
 if(j.command_review&&(j.workspace!=='isolated-copy'||j.role==='reviewer'||j.file_access||
    !j.tools.some(t=>!['research','filesystem'].includes(t))||
    j.approved_providers.some(id=>config.providers[id].backend!=='codex')))
  fail('逐条命令确认需要支持交互的隔离执行任务');
 const issues:JobPolicyIssue[]=[];
 const issue=(fields:string[],code:JobPolicyIssue['code'],constraint:string,allowed:string[])=>
  issues.push({path:fields[0],fields,code,constraint,allowed});
 if(j.workspace==='text'&&(j.bundle||j.tools.some(t=>t!=='research')))
  issue(['workspace',...(j.bundle?['bundle']:[]),...(j.tools.some(t=>t!=='research')?['tools']:[])],
   'conflict','workspace=text 不能同时使用 bundle 或文件/执行工具',[
    '纯文本任务使用 workspace=text，不传 bundle，tools 仅可为空或 research',
    '文件或执行任务设置 workspace=isolated-copy，并使用已登记的 bundle'
   ]);
 if(j.file_access){
  if(j.workspace!=='isolated-copy')issue(['file_access','workspace'],'conflict',
   'file_access 需要 workspace=isolated-copy',['workspace=isolated-copy']);
  if(!j.tools.includes('filesystem'))issue(['file_access','tools'],'missing',
   'file_access 需要 tools 包含 filesystem',['tools 至少包含 filesystem']);
  if(j.tools.some(t=>t!=='filesystem'&&t!=='research'))issue(['file_access','tools'],'conflict',
   '指定 file_access 时，tools 只能包含 filesystem 和可选的 research',['tools=["filesystem"]','tools=["filesystem","research"]']);
  if(j.role==='reviewer'&&j.file_access==='write')issue(['role','file_access'],'unsupported',
   'reviewer 角色仅允许只读文件权限',['role=reviewer 且 file_access=read','写入任务使用 developer 角色']);
 }
 if(j.selected_files){
  if(!j.bundle)issue(['selected_files','bundle'],'missing',
   'selected_files 必须关联一个已登记的 bundle',['在 worker_list 返回的 inbox 中登记材料包并设置 bundle']);
  if(j.workspace!=='isolated-copy')issue(['selected_files','workspace'],'conflict',
   'selected_files 只能用于 workspace=isolated-copy',['workspace=isolated-copy']);
  if(!j.tools.some(t=>t!=='research'))issue(['selected_files','tools'],'missing',
   'selected_files 需要至少一种文件或执行工具',['tools 包含 filesystem 或其他隔离执行工具']);
 }
 if(j.bundle&&j.classification!=='approved-copy')issue(['bundle','classification'],'conflict',
  'bundle 需要 classification=approved-copy',['classification=approved-copy']);
 if(issues.length)throw new JobPolicyError(issues);
 const approvedCopy=j.classification==='approved-copy'&&j.workspace==='isolated-copy'&&
  j.provider!=='auto'&&config.providers[j.provider]?.backend==='codex';
 if((j.network==='public-search')!==j.tools.includes('research')||
   j.network==='public-search'&&!(approvedCopy||!j.bundle&&['public','sanitized'].includes(j.classification)))
  fail('公开检索需要启用 research，副本应由本人在指定站点核对');
 if(j.role==='reviewer'&&j.tools.some(t=>!['filesystem','research'].includes(t)))fail('审查角色只允许只读文件或公开检索');
}
export function inputs(j:Job):Files{
 const project=j.bundle?workspace(j.bundle):undefined;
 return project?projectFiles(project,j,config.providers[project.provider]):readBundle(dataRoot,j);
}
export function save(id:string,before:Files,after:Files,j:Job,tests:unknown[],turn=0){
 const parent=path.join(dataRoot,'jobs',id,...(turn?['turns']:[]));
 fs.mkdirSync(parent,{recursive:true});
 const folder=turn?path.join(parent,String(turn)):parent;
 const stage=fs.mkdtempSync(path.join(parent,'.save-'));
 try{
  const result=writeResults(stage,before,after,j,tests);
  // Publish a turn with a single rename, leaving no partial evidence on a
  // failed export. SDK results share a directory with the task metadata.
  if(turn){
   requireUnused(folder);
   fs.renameSync(stage,folder);
  }else publishResults(stage,folder);
  return {folder,...result};
 }finally{fs.rmSync(stage,{recursive:true,force:true})}
}
function requireUnused(dest:string){
 if(fs.lstatSync(dest,{throwIfNoEntry:false}))
  throw Object.assign(Error('已有成果，禁止覆盖'),{code:'EEXIST'});
}
function publishResults(stage:string,folder:string){
 const names=fs.readdirSync(stage).filter(n=>n!=='manifest.json').sort();
 names.push('manifest.json');
 for(const name of names)requireUnused(path.join(folder,name));
 const published:string[]=[];
 try{
  for(const name of names){
   const src=path.join(stage,name),dest=path.join(folder,name);
   if(name==='files')fs.renameSync(src,dest);
   else fs.linkSync(src,dest);
   published.push(name);
  }
 }catch(e){
  for(const name of published.reverse()){
   const dest=path.join(folder,name);
   if(name==='files')fs.renameSync(dest,path.join(stage,name));
   else fs.unlinkSync(dest);
  }
  throw e;
 }
}
function writeResults(folder:string,before:Files,after:Files,j:Job,tests:unknown[]){
 const artifacts:Array<{file:string,bytes:number,sha256:string,status:string}>=[];
 let diff='',skipped=j.output.includes('patch')&&after.excluded?
  Object.values(after.excluded).reduce((n,count)=>n+count,0):0;
 for(const file of new Set([...before.keys(),...after.keys()])){
  const a=before.get(file),b=after.get(file);
  if(!b&&after.excluded)continue;
  if(equalContent(a,b))continue;
  if(b&&!Buffer.isBuffer(b))fail('大文件变更超出产物回收上限');
  const status=!b?'deleted':!a?'added':'modified';
  const sha256=b?createHash('sha256').update(b).digest('hex'):'';
  artifacts.push({file,bytes:b?.length||0,sha256,status});
  if(b&&j.output.includes('artifacts')){
   const dest=path.join(folder,'files',safeName(file));fs.mkdirSync(path.dirname(dest),{recursive:true});
   fs.writeFileSync(dest,b,{flag:'wx'});
  }
  if(j.output.includes('patch')){
   const left=a?textFile(a):'',right=b?textFile(b):'';
   if(left===undefined||right===undefined||left.length+right.length>300000||diff.length>1000000){skipped++;continue}
   const patch=createTwoFilesPatch(a?'a/'+file:'/dev/null',b?'b/'+file:'/dev/null',left,right,'','',{maxEditLength:1500,timeout:300});
   if(patch)diff+=patch;else skipped++
  }
 }
 const write=(name:string,value:string)=>{
  fs.writeFileSync(path.join(folder,name),value);
  return createHash('sha256').update(value).digest('hex');
 };
 const patch_sha256=diff?write('changes.patch',diff):undefined;
 const tests_sha256=j.output.includes('test_report')?write('tests.json',JSON.stringify(tests,null,2)):undefined;
 const manifest_sha256=write('manifest.json',JSON.stringify({artifacts,skipped,excluded:after.excluded},null,2));
 return {artifacts:artifacts.slice(0,50),count:artifacts.length,patch:!!diff,patchSkipped:skipped,
  patch_sha256,tests_sha256,manifest_sha256,...(after.excluded?{excluded:after.excluded}:{})}
}

