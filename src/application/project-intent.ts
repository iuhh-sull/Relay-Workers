import {z} from 'zod';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {localPath} from '../config/location.js';
import {destination} from '../config/site-access.js';
import {config,fail,jobInput,safeName,validate,type Job} from '../task-policy.js';
import {rehearsal} from '../core/variant.js';
import {projectId} from '../config/fields.js';
import {prepareJob,stageJob,persist,type RecordJob} from '../state.js';
import {assistantCeiling} from '../permissions/assistant.js';
import {accessLevels,projectCapacity,workspace,workspaceIssue,projectAlias,projectTools,reviewModes,type Workspace} from '../permissions/workspaces.js';

const shape=jobInput.shape;
export const projectRequest={
 task:shape.task,bundle:projectId.optional(),folder:z.string().trim().min(1).max(2048).optional(),
 assistant_id:shape.assistant_id,provider:z.string().optional(),access:z.enum(accessLevels).optional(),
 mode:z.enum(reviewModes).optional(),public_search:z.boolean().optional(),capacity:projectCapacity.optional(),role:shape.role,selected_files:shape.selected_files,
 model:shape.model,effort:shape.effort,timeout:shape.timeout,max_turns:shape.max_turns,token_budget:shape.token_budget,
 expected_destination:z.string().regex(/^[a-f0-9]{64}$/).optional()
};
const request=z.strictObject(projectRequest);
type Intent=z.infer<typeof request>;
export type Proposal=Pick<Workspace,'folder'|'bundle'|'access'|'mode'|'capacity'|'public_search'>;

export function projectJob(w:Workspace,values:Partial<Intent>&{task:string}):Job{
 const access=values.role==='reviewer'?'read':values.access??w.access;
 if(values.provider&&values.provider!==w.provider||values.assistant_id&&values.assistant_id!==w.assistant_id||
    values.mode&&values.mode!==w.mode)fail('请沿用工作区的站点、助手和确认方式，或在工作台更改项目设置');
 const job=jobInput.parse({
  ...projectTools(access,w.mode,values.public_search??w.public_search===true),task:values.task,role:values.role,provider:w.provider,approved_providers:[w.provider],
  assistant_id:w.assistant_id,bundle:w.bundle,workspace:'isolated-copy',classification:'approved-copy',
  model:values.model,effort:values.effort,timeout:values.timeout,max_turns:values.max_turns,token_budget:values.token_budget,
  selected_files:values.selected_files
 });
 validate(job);
 const issue=workspaceIssue(w,job,config.providers[w.provider]);
 if(issue)fail(issue);
 return job;
}
export function projectIntent(input:unknown):{job:Job,proposal?:Proposal}{
 if(rehearsal)fail('本机演练不读取宿主项目');
 const q=request.parse(input);
 const {folder}=q;
 if(folder&&!localPath(folder))fail('folder 应为本机项目文件夹的完整路径');
 const bundle=q.bundle??(folder?projectAlias(path.resolve(folder)):undefined);
 if(!bundle)fail('请用 bundle 引用已有项目，或用 folder 提议新目录');
 safeName(bundle);
 const w=workspace(bundle);
 const provider=w?.provider??q.provider;
 if(!provider||!Object.hasOwn(config.providers,provider)||config.providers[provider].backend!=='codex')
  fail('首次导入需要指定一个交互站点 provider');
 if(q.expected_destination&&destination(config.providers[provider])!==q.expected_destination)fail('站点绑定已变化，请重新授权');
 if(w){
  if(q.capacity)fail('已有工作区请在项目设置中调整副本容量');
  if(folder&&path.relative(w.folder,path.resolve(folder)))fail('项目名已用于其他目录，请另选名称');
  return {job:projectJob(w,q)};
 }
 if(!folder)fail('未找到已授权工作区，请先用 folder 和 provider 提议导入。固定副本请使用 op=spawn');
 if(q.selected_files)fail('首次导入还未授权目录，请先移除 selected_files，授权后可按文件派单');
 const access=q.role==='reviewer'?'read':q.access??'exec',mode=q.mode??'auto';
 // This is a proposal only. Approval persists the actual checkbox value.
 const public_search=q.public_search??(access==='exec'&&mode==='auto'&&assistantCeiling(q.assistant_id).policy?.public_search!==false);
 const job=jobInput.parse({...projectTools(access,mode,public_search),provider,assistant_id:q.assistant_id,approved_providers:[provider],
  role:q.role,task:q.task,workspace:'isolated-copy',classification:'approved-copy',project_id:bundle,
  model:q.model,effort:q.effort,timeout:q.timeout,max_turns:q.max_turns,token_budget:q.token_budget});
 validate(job);
 // No read, stat or realpath of a proposed host folder before local consent.
 return {job,proposal:{bundle,folder,access,mode,capacity:q.capacity,public_search}};
}
export function stageProposal(job:Job,proposal:Proposal){
 const files=new Map();
 const entry=prepareJob(randomUUID(),job,job.provider,files);
 entry.context!.projectProposal=proposal;
 return stageJob(entry,files,()=>{persist(entry);return entry});
}
export function pendingProposal(r:RecordJob):Proposal|undefined{
 return r.status==='awaiting_confirmation'&&!r.job.bundle?r.context?.projectProposal:undefined;
}
