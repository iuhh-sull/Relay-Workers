import {recordLaunch} from './runtime/task-resources.js';
import {diskSize} from './permissions/file-content.js';
import {Agent,Runner,tool,webSearchTool,OpenAIResponsesModel,setTracingDisabled} from '@openai/agents';
import {sdkContext,sdkEffortReceipt,sdkReads} from './context/sdk.js';
import {deliveryNote} from './runtime/delivery-note.js';
import {finishCollection} from './application/collection.js';
import {createHash,randomUUID} from 'node:crypto';
import {recordInteractions} from './context/index.js';
import {z} from 'zod';
import {JobRegistry} from 'codex-subagent-mcp/build/jobs.js';
import {Box} from './box.js';
import {save,clean,fail,config,resolveJobConfig,safeName,WorkerError,type Job,type Files} from './policy.js';
import {type RecordJob,note,access,checkExtensions,instructions,create,lease,persist,persistPreview,cancelled} from './state.js';
import {catalog,connect,errCode,observeSdk,recordUsage} from './gateway.js';
import {elapsed,recordTiming,toolTime} from './transport/timing.js';
import {requireActive} from './permissions/active.js';
setTracingDisabled(true);
// Admission and the execution lease both enforce the live, shared site budget.
const jobs=new JobRegistry({maxRunningJobs:Number.MAX_SAFE_INTEGER,retentionMs:3600000,maxFinishedJobs:40});
export const active=new Map<string,AbortController>();
export function shutdown(){jobs.cancelAll();for(const ctrl of active.values())ctrl.abort()}
function copyPath(path:string){
 try{return safeName(path.replace(/^\/work\//,'').replace(/^(?:\.\/)+/,''))}
 catch(error){if(error instanceof WorkerError)return;throw error}
}
function rejectedFile(reason:'outside_work_dir'|'file_too_large_32mb'|'not_found'){
 const message=reason==='outside_work_dir'?'Use a permitted relative path inside /work.':
  reason==='file_too_large_32mb'?'Limit each file to 32 MiB.':'Check the file path with list_files.';
 return JSON.stringify({error:reason,executed:false,message});
}
async function execute(r:RecordJob,files:Files,ctrl:AbortController,notify:(event:any,s:string)=>void){
 const j=r.job;
 checkExtensions(r);
 const effort=z.enum(['none','minimal','low','medium','high','xhigh','max']).optional().parse(j.effort);
 const release=lease(r.id);
 const timer=j.timeout?setTimeout(()=>ctrl.abort(),j.timeout*1000):undefined;
 const watcher=setInterval(()=>{if(cancelled(r.id))ctrl.abort()},400);
 let box:Box|undefined;
 const tests:any[]=[];
 try{
  r.pid=process.pid;persist(r);
  const mode=access(j);
  if(j.workspace==='isolated-copy'){
   box=new Box(j.timeout,ctrl.signal,diskSize(files),r);
   const info=await box.info(mode==='exec');recordLaunch(r,info,box.effective);note(r,'断网容器已启动 '+info.available.join(' '));await box.stage(files)
  }
  const limits=()=>{
   requireActive(r);
   if(ctrl.signal.aborted||cancelled(r.id))fail('任务已停止');
   if(j.token_budget&&r.meter.used>=j.token_budget)fail('任务预算已用完');
  };
  const tools:any[]=[];
  const reads=sdkReads();
  if(mode&&box){
   const b=box;
   const measured=async(invoke:()=>Promise<any>)=>{
    const start=performance.now();
    const result=await invoke();
    toolTime(r,elapsed(start,performance.now()));
    return result;
   };
   const event=(name:string)=>{limits();if(++r.meter.tools>j.max_turns*6&&j.max_turns)fail('工具调用超过上限');note(r,name);notify({type:'item.completed',item:{type:'command_execution'}},name)};
   const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
   const executeOnce=async(name:string,args:unknown,invoke:()=>Promise<any>)=>{
    const c=r.context??={};
    if(['started','uncertain'].includes(c.sdkExecution?.state))fail('尚有未核对的执行记录');
    const intent={execution_id:randomUUID(),name,args_sha256:digest(args),at:Date.now(),state:'started'};
    c.sdkExecution=intent;
    persist(r,undefined,[{kind:'execution',data:intent}]);
    try{
     limits();
     const value=await measured(invoke);
     c.sdkExecution={...intent,state:'finished',result_sha256:digest(value),code:value?.code,timeout:value?.timeout};
     persist(r,undefined,[{kind:'execution',data:c.sdkExecution}]);
     return value;
    }catch(e){
     c.sdkExecution={...intent,state:'uncertain'};
     ctrl.abort();
     persist(r,undefined,[{kind:'execution',data:c.sdkExecution}]);
     throw e;
    }
   };
   tools.push(tool({name:'list_files',description:'List files in the isolated workspace',parameters:z.object({}),execute:async()=>{event('list_files');return JSON.stringify(await measured(()=>b.ask({op:'list'}))).slice(0,12000)}}));
   tools.push(tool({name:'read_file',description:'Read UTF-8 by relative path. Use cursor=null first, then pass next_cursor with the same path for truncated pages.',
    parameters:z.object({path:z.string(),cursor:z.string().nullable().default(null)}),execute:async({path,cursor},_context,details)=>{
    event('read_file');
    const name=copyPath(path);
    if(!name)return rejectedFile('outside_work_dir');
    const file=await measured(()=>b.ask({op:'get',name}));
    if(file.unavailable)return rejectedFile('not_found');
    return reads.result(details?.toolCall?.callId,path,Buffer.from(file.data,'base64'),cursor)
   }}));
   if(mode!=='read')tools.push(tool({name:'write_file',description:'Write UTF-8 file to the isolated copy',parameters:z.object({path:z.string(),text:z.string()}),execute:async({path,text},_context,details)=>{
    event('write_file');
    // Reject bad arguments before recording an execution intent. Once the
    // request reaches the bridge, a missing receipt must still stop the task.
    const name=copyPath(path);
    if(!name)return rejectedFile('outside_work_dir');
    if(Buffer.byteLength(text)>32*1024**2)return rejectedFile('file_too_large_32mb');
    const write={tool:'write_file',state:'started'};
    tests.push(write);
    try{
     await executeOnce('write_file',{path:name,text},async()=>{
      const result=await b.ask({op:'put',name,data:Buffer.from(text).toString('base64')});
      if(result?.ok!==true)fail('写入回执不完整');
      return result;
     });
     reads.written(details?.toolCall?.callId,path,text);
     write.state='finished';return 'ok'
    }catch(e){write.state='uncertain';ctrl.abort();throw e}
   }}));
   if(mode==='exec')tools.push(tool({name:'run',description:'Run a Linux shell command inside the offline throwaway container in /work',parameters:z.object({command:z.string()}),execute:async({command})=>{
    event('run');
    const t=await executeOnce('run',{command},()=>b.ask({op:'exec',command,seconds:j.timeout}));
    const row={command:clean(command).slice(0,4000),code:t.code,timeout:t.timeout,truncated:t.truncated,stdout:clean(t.stdout)};
    // Only the local test report uses log redaction. The transport's
    // outboundPayload inspects the original tool result before forwarding.
    tests.push(row);return JSON.stringify({code:t.code,timeout:t.timeout,truncated:t.truncated,stdout:t.stdout})
   }}))
  }
  if(j.network==='public-search')tools.push(webSearchTool());
  let final='',error='未连接到允许自动执行的供应商';
  for(const id of [r.provider]){
   if(config.providers[id].backend!=='sdk')continue;
   let detach:(()=>void)|undefined;
   try{
    limits();
    r.provider=id;
    const client=await connect(id);
    let last=-Infinity;
    detach=observeSdk(client,{
     retry:r.context?.configSnapshot?.continuity??r.job.continuity,
     check:limits,diagnostic:message=>note(r,message),
     effort:sdkEffortReceipt(r),
     timing:sample=>recordTiming(r,sample),
     attempt(kind,n,auxiliary){
      r.retry=undefined;
      if(kind==='responses'&&n===1){
       if(auxiliary)r.meter.titles=(r.meter.titles??0)+1;
       else r.meter.turns++;
      }
      if(n>1)r.meter.retries=(r.meter.retries??0)+1;
      r.meter.attempts=(r.meter.attempts??0)+1;
      note(r,(kind==='models'?'目录':'模型')+'请求 · 尝试 '+n)
     },
     wait(_,notice){r.retry=notice;note(r,notice.reason)},
     usage(_,usage){recordUsage(r.meter,usage)},
     ...sdkContext(r,reads),
     preview(text){r.preview_text=clean(text).slice(-32000);if(!text||Date.now()-last>=250){last=Date.now();persistPreview(r)}}
    });
    const models=await catalog(client,ctrl.signal);
    const row=models.find(x=>x.id===r.model);
    if(!row)fail('站点没有指定模型');
    if(j.effort&&row.efforts.length&&!row.efforts.includes(j.effort))fail('该站模型不支持指定 effort');
    if(Number.isSafeInteger(row.context)&&row.context&&row.context>0)
     (r.context??={}).capacity=Math.min(row.context,r.context?.capacity??Infinity);
    const model=new OpenAIResponsesModel(client,r.model);
    const agent=new Agent({name:'Worker',instructions:config.roles[j.role],model,tools,modelSettings:{store:false,parallelToolCalls:false,maxTokens:j.max_tokens,...(effort?{reasoning:{effort}}:{})}});
    const runner=new Runner({tracingDisabled:true});
    const opts={signal:ctrl.signal,maxTurns:j.max_turns||null};
    const prompt=instructions(r,files);
    recordInteractions(r,[{role:'user',content:j.task}],[]);persist(r);
    if(j.stream){
     const response=await runner.run(agent,prompt,{...opts,stream:true});
     for await(const _ of response)limits();
     await response.completed;final=String(response.finalOutput??'')
    }else final=String((await runner.run(agent,prompt,opts)).finalOutput??'');
    if(!final.trim())fail('模型未返回有效结果');
    break
   }catch(e){
    final='';
    error=errCode(e);note(r,error);
   }finally{detach?.();r.retry=undefined}
  }
  if(!final)fail(error);
  const output=box?save(r.id,files,await box.collect(),j,tests):{};
  r.status='completed';r.result={answer:clean(final).slice(0,32000),...output,tests:tests.map(t=>({code:t.code,timeout:t.timeout}))};
  finishCollection(r,files);
  await deliveryNote(r);
 }finally{clearTimeout(timer);clearInterval(watcher);try{await box?.close()}finally{release();r.pid=undefined}}
}
export function startAuto(j:Job,id:string,files:Files){
 if(config.providers[id].backend!=='sdk')fail('这个站点需要交互式确认');
 const ctrl=new AbortController();
 let r:RecordJob;
 const {job,version,snapshot}=resolveJobConfig(j,id);
 const jobId=jobs.start({model:job.model,reasoningEffort:job.effort??null,controller:ctrl,run:async(hooks:any)=>{
  await Promise.resolve();
  if(!r)throw Error('initialization failed');
  try{
   await execute(r,files,ctrl,hooks.onEvent);
   return {threadId:r.id,exitCode:0,errors:[],finalMessage:r.result.answer,applied:{sandbox:{state:'unconfirmed',requested:null,applied:null}}}
  }catch(e){
   const unknown=r.context?.sdkExecution?.state==='uncertain';
   r.status=cancelled(r.id)?'cancelled':unknown?'interrupted':'failed';r.error=unknown?'执行结果不确定，禁止重放':ctrl.signal.aborted?'执行已取消或超时':errCode(e);
   throw new Error(r.error)
  }finally{
   // A cancellation already owns the final task record. Never overwrite it
   // with this attempt's stale cursor, or retain a controller on write error.
   try{if(!cancelled(r.id))persist(r)}finally{active.delete(r.id)}
  }
 }});
 r=create(jobId,{...j,config_version:version,project_version:snapshot.project_version},id,files);active.set(r.id,ctrl);return r
}
