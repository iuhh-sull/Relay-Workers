import {z} from 'zod';
import {assistantConfig,permissions,extensions,memory,serviceDefaults,checkDiscriminator,write} from './service-schemas.js';
import {clean,configAction,extensionAction,fail,jobInput,permissionAction} from '../policy.js';
import {UUID,read,enqueue,messages,clearMessages,editMessage,reorderMessages,removeMessage,
 checkpointJob,readCheckpoint,memoryAction} from '../state.js';
import {handoffText} from '../context/index.js';
import {component,buildInfo} from '../components.js';
import {readReview,recordReview} from '../artifacts/receipt.js';
import {review} from '../artifacts/review.js';
import {usageDetails,channelStats,routeDetails} from './usage.js';
import {executionPhase} from '../runtime/execution-phase.js';
import {computeWarnings,resources} from '../runtime/task-resources.js';
import {scheduleJob,pendingJobs,paused,scheduling} from '../orchestration/scheduler.js';
import {planFields,planInput} from '../orchestration/plan.js';
import {capabilities,request,requestRetryStop} from '../orchestration/control.js';
import {compactConnected,runtimeCapabilities} from '../runtime/connections.js';
import {recordedCall} from './legacy.js';
import {queuePage,textRange} from './feedback.js';
import {messageReceipt} from '../sessions/queue.js';
import {taskScope} from '../permissions/task.js';
import {toolSummary} from '../permissions/live-tools.js';
import {rehearsal} from '../core/variant.js';
import {syncAuthorizedProject,workspaceSyncSummary} from '../runtime/workspace-sync.js';
import {localProcessSettings} from '../application/process-settings.js';
import {projectBoard,postNote,postMany,readBoard} from '../application/project-board.js';
import {retryFields} from '../config/runtime.js';

const uuid=z.string().regex(UUID);
const job={job_id:uuid};
const message=z.string().min(1).max(8000).regex(/^[^\x00-\x08\x0b-\x1f\x7f]+$/);
const optionalWrite={operation_id:write.operation_id.optional(),expected_version:write.expected_version.optional()};
const mutation=z.strictObject({...job,...write});
const inspection=z.strictObject({...job,...optionalWrite,op:z.enum(['inspect','record','get']).default('inspect'),
 event:z.int().positive().optional(),commands:z.array(z.string().min(1).max(1399)).max(50).optional(),
 scope:z.array(z.string().min(1).max(200)).max(1000).optional()});
const values=z.record(z.string(),z.unknown());
const entry=(description:string,schema:z.ZodType)=>({description,schema});

export const actions={
 assistant_list:entry('列出已登记助手。',z.strictObject({})),
 assistant_create:entry('创建独立助手配置，expected_version 为 0。',z.strictObject({
  ...write,assistant_id:z.string().min(1).max(128),values:values.default({})})),
 assistant_config:entry('读取、预览、更新及回滚指定助手配置。写入需操作编号和配置版本。',
  assistantConfig),
 assistant_capabilities:entry('查看配置目录及能力说明，默认摘要，可筛选或查全量。',z.strictObject({
  assistant_id:z.string().min(1).max(128).optional(),detail:z.enum(['summary','full']).optional(),
  only_active:z.boolean().optional(),query:z.string().min(1).max(128).optional(),
  offset:z.int().nonnegative().optional(),limit:z.int().min(1).max(200).optional()})),
 worker_enqueue:entry('向指定任务追加 FIFO 消息，或传 job 新建待调度交互任务，初始版本为 0。depends_on 默认等待完整答复，可指定 requirement 等核验通过 verified 或本人接受 accepted。不会转发前置材料。',z.strictObject({
  ...write,job_id:uuid.optional(),message:message.optional(),job:jobInput.optional(),
  ...planFields})),
 worker_queue:entry('list 按 offset 和 limit 分页查看消息短摘，默认 10 条。可编辑、撤回、清空或按完整 ids 排序。op=jobs 查看调度队列。同域项目用 post 发布短摘要，post_many 用 to_job_ids 定向给 2–8 个任务，board 增量读取。',z.union([z.strictObject({
  job_id:uuid.optional(),...optionalWrite,op:z.enum(['list','receipt','edit','remove','reorder','clear','jobs']).default('list'),
  offset:z.int().nonnegative().optional(),limit:z.int().min(1).max(50).optional(),
  message_id:uuid.optional(),message:message.optional(),ids:z.array(uuid).max(1000).optional()}),postNote,postMany,readBoard])),
 worker_pause:entry('请求暂停排队或交互任务，保留 FIFO。',mutation),
 worker_resume:entry('解除暂停，已中断的请求需另行核对。',mutation),
 worker_retry:entry('人工请求运行时继续仍保留的中断请求，禁止重放工具。',mutation),
 worker_checkpoint:entry('保存本地检查点并返回元数据。',mutation),
 worker_recover:entry('只读核对检查点与当前任务，可携带通用操作编号和版本。恢复同站任务请使用 worker_continue。',z.strictObject({...job,...optionalWrite,checkpoint_id:uuid.optional()})),
 worker_compact:entry('请求原生压缩。交互终端在下一轮历史核实前只回报已受理。',mutation),
 worker_handoff:entry('按 offset 和 limit 分段预览同站交接，不进行投递。',z.strictObject({...job,...textRange})),
 worker_review:entry('只读检查基线、回传文件及当前副本冲突。',inspection),
 worker_verify:entry('核对变更范围与指定测试命令的执行证据，不运行回传脚本。',inspection),
 worker_diagnostics:entry('任务状态、暂停、恢复及能力诊断。',z.strictObject(job)),
 worker_usage:entry('查询记录的用量，缺失项表示未知。',z.strictObject(job)),
 worker_permissions:entry('查询、检查或申请权限，禁止自行批准。',permissions),
 worker_extensions:entry('列出、检查或预览组件。',extensions),
 worker_memory:entry('在精确授权范围内管理私有记忆。写入需操作编号及版本。',memory),
 worker_control:entry('查看任务控制状态。op=retry_mode 修改重试方式，op=stop_retry 停止本轮重试，保留终端及在途答复。op=sync 将自动工作区新增文件加入原任务，保留同名内容。',z.union([
  z.strictObject({...job,op:z.literal('status').default('status')}),
  z.strictObject({...job,...optionalWrite,op:z.literal('stop_retry')}),
  z.strictObject({...job,...optionalWrite,...retryFields,op:z.literal('retry_mode')}),
  mutation.extend({op:z.literal('sync')})
 ]))
};

export function normalizeAction(name:string,input:any){
 if(!Object.hasOwn(actions,name)||!input||typeof input!=='object'||Array.isArray(input))fail('未知操作或参数错误');
 const v={...input};
 if(v.action!==undefined&&v.action!==name)fail('动作名称冲突');
 delete v.action;
 if(v.op===undefined&&serviceDefaults.has(name))v.op=serviceDefaults.get(name);
 checkDiscriminator(name,v);
 function alias(from:string,to:string){
  if(v[from]===undefined)return;
  if(v[to]!==undefined&&v[to]!==v[from])fail('参数版本或编号冲突');
  v[to]=v[from];delete v[from];
 }
 alias('operationId','operation_id');alias('expectedVersion','expected_version');
 if(name.startsWith('worker_')&&!['worker_memory','worker_extensions','worker_permissions'].includes(name))alias('id','job_id');
 return actions[name as keyof typeof actions].schema.parse(v) as Record<string,any>;
}
function delegate(name:string,v:Record<string,any>){
 const {operation_id:operationId,expected_version:expectedVersion,...args}=v;
 const params={...args,operationId,expectedVersion};
 switch(name){
  case 'assistant_list':return configAction({op:'list'});
  case 'assistant_create':
   if(expectedVersion!==0)fail('新助手预期版本应为 0');
   return configAction({...params,op:'create'});
  case 'assistant_config':return configAction(params);
  case 'assistant_capabilities':return configAction({...params,op:'catalog'});
  case 'worker_permissions':return permissionAction(params);
  case 'worker_extensions':return extensionAction(params);
  case 'worker_memory':return memoryAction(v);
  default:fail('操作未注册');
 }
}
function mutationKeys(v:unknown){return z.object(write).parse(v)}

export async function action(name:string,input:any,signal?:AbortSignal):Promise<any>{
 if(name==='worker_components'){
  z.strictObject({action:z.literal('worker_components').optional(),op:z.literal('list')}).parse(input);
  return {...await component({action:'list'}),build:buildInfo()};
 }
 const v=normalizeAction(name,input);
 if(name.startsWith('assistant_')||['worker_memory','worker_permissions','worker_extensions'].includes(name))
  return delegate(name,v);
 const {operation_id:operation,expected_version:expected}=v;
 if(name==='worker_enqueue'&&v.job){
  if(v.job_id||v.message!==undefined)fail('请分开提交任务与消息');
  const {priority,depends_on,group,deadline,requirement}=v;
  return scheduleJob(v.job,planInput.parse({priority,depends_on,group,deadline,requirement}),operation,expected);
 }
 if(name==='worker_queue'&&(v.op==='post'||v.op==='post_many'||v.op==='board'))return projectBoard(v);
 if(name==='worker_queue'&&v.op!=='list'&&(v.offset!==undefined||v.limit!==undefined))fail('仅消息列表支持按页查看');
 if(name==='worker_queue'&&v.op==='jobs')return {jobs:pendingJobs()};
 const id=uuid.parse(v.job_id);
 if(name==='worker_control'&&v.op==='stop_retry')return requestRetryStop(id,operation,expected);
 if(name==='worker_control'&&v.op==='retry_mode')
  return {job_id:id,retry_mode:v.retry_mode,...localProcessSettings(v)};
 const stamp=()=>({job_id:id,version:read(id).event??0});
 switch(name){
  case 'worker_enqueue':{
   if(Object.keys(planFields).some(k=>v[k]!==undefined))fail('消息不支持调度参数');
   enqueue(id,message.parse(v.message),operation,expected);
   return messageReceipt(id,operation);
  }
  case 'worker_queue':{
   if(v.op==='receipt')return messageReceipt(id,write.operation_id.parse(operation));
   if(v.offset!==undefined||v.limit!==undefined)return {...stamp(),...queuePage(messages(id),v)};
   if(v.op!=='list')mutationKeys(v);
   if(v.op==='clear')clearMessages(id,expected,operation);
   if(v.op==='edit')editMessage(id,uuid.parse(v.message_id),message.parse(v.message),expected,operation);
   if(v.op==='remove')removeMessage(id,uuid.parse(v.message_id),expected,operation);
   if(v.op==='reorder')reorderMessages(id,z.array(uuid).parse(v.ids),expected,operation);
   return {...stamp(),queue:messages(id)};
  }
  case 'worker_checkpoint':{
   const checkpoint=checkpointJob(id,expected,operation);
   return {...stamp(),checkpoint};
  }
  case 'worker_pause':return request(id,'pause',operation,expected);
  case 'worker_resume':return request(id,'resume',operation,expected);
  case 'worker_retry':return request(id,'retry',operation,expected);
  case 'worker_compact':{
   if(!runtimeCapabilities(id).compact&&read(id).context?.terminal?.compactable!==undefined)
    return request(id,'compact',operation,expected);
   return recordedCall(id,operation,[name,expected],()=>{
    signal?.throwIfAborted();
    if(read(id).event!==expected)fail('任务版本冲突，请刷新');
    if(!runtimeCapabilities(id).compact)fail('当前运行时无法核验压缩结果，未发起压缩');
   },async()=>{
    const result=await compactConnected(id,signal??new AbortController().signal,expected);
    return {...stamp(),operation_id:operation,result,compacted:result==='compacted'};
   });
  }
 }
 const r=read(id),base={job_id:id,version:r.event??0};
 switch(name){
  case 'worker_recover':{
   const saved=readCheckpoint(id,v.checkpoint_id);
   if(!saved){
    if(v.checkpoint_id)fail('没有匹配的检查点');
    return {...base,checkpoint:null,queue_length:messages(id).length,status:r.status,requires_review:false,replayed:false};
   }
   const {record,queue,...checkpoint}=saved;
   return {...base,checkpoint,checkpoint_queue_length:queue.length,queue_length:messages(id).length,
    generation_changed:record.generation!==r.generation,requires_review:true,replayed:false};
  }
  case 'worker_handoff':return {...base,provider:r.provider,text:clean(handoffText(r)),delivered:false};
  case 'worker_review':case 'worker_verify':
   if(v.op==='get')return readReview(id,z.int().positive().parse(v.event));
   if(v.op==='record'){
    mutationKeys(v);
    return recordReview(id,name,v.commands??[],v.scope,operation,expected);
   }
   return {...base,...review(r,v.commands,v.scope)};
  case 'worker_usage':return {...base,...(rehearsal?{demo:true}:{}),usage:r.meter,interactions:r.interactions,provider:r.provider,model:r.model,backend:r.backend,
    applied_compute:r.context?.appliedCompute,resources:resources(r),
    execution_phase:rehearsal?undefined:executionPhase(r),agents:r.context?.agents,
    status:r.status,task_scope:taskScope(r.job),tool_status:toolSummary(r),destination:r.context?.destination,
    awaiting_input:r.status==='interrupted'&&!!r.pid&&r.context?.awaitingInput===true,...usageDetails(r)};
  case 'worker_control':case 'worker_diagnostics':
   if(name==='worker_control'&&v.op==='sync')return syncAuthorizedProject(r,operation,expected);
   return {...base,...(rehearsal?{demo:true}:{}),status:r.status,provider:r.provider,model:r.model,paused:paused(id),retry:r.retry,
    execution_phase:rehearsal?undefined:executionPhase(r),agents:r.context?.agents,
    workspace_sync:workspaceSyncSummary(r),
    backend:r.backend,task_scope:taskScope(r.job),tool_status:toolSummary(r),destination:r.context?.destination,
    awaiting_input:r.status==='interrupted'&&!!r.pid&&r.context?.awaitingInput===true,
    ...(name==='worker_diagnostics'?{...routeDetails(r),...scheduling(r),channel:channelStats(r),limit:r.limit,recent_attempts:r.timing?.recent,
      compute:r.compute,applied_compute:r.context?.appliedCompute,...(computeWarnings(r)?{compute_warnings:computeWarnings(r)}:{}),resources:resources(r),oom:r.context?.oom}:{}),
    generation:r.generation,interactions:r.interactions,queue_length:messages(id).length,capabilities:capabilities(r)};
  default:fail('未知操作');
 }
}
