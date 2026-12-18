import {z} from 'zod';
import {fail} from '../core/errors.js';
import {rehearsal} from '../core/variant.js';
import {cancelled,read,snapshot,type RecordJob} from '../state.js';
import {append,head,mutate} from '../sessions/events.js';
import {writeFact} from '../sessions/facts.js';
import {once,store} from '../storage/database.js';
import {component} from '../components.js';
import {inventory,maximum,searchBlock,policyKey,savedDefaults,setLocal,defaultsKey,toolPolicy,toolSummary,type ToolPolicy} from '../permissions/live-tools.js';
import {activeNames,selection,boxDefinitions,toolNames,type Selection} from '../permissions/toolset.js';
import {requireActive} from '../permissions/active.js';
import {canRollover} from '../context/index.js';

const int=z.int().nonnegative();
const request={job_id:z.uuid(),revision:int,expected_version:int,policy_version:int,operation_id:z.uuid()};
const schema=z.discriminatedUnion('op',[
 z.strictObject({job_id:z.uuid(),op:z.literal('get')}),
 z.strictObject({...request,op:z.literal('set'),choice:selection,confirmed:z.boolean(),review_seconds:z.int().min(1).max(3600).optional(),
  save_default:z.boolean().optional(),default_version:int.optional()}),
 z.strictObject({...request,op:z.literal('reset_default'),default_version:int}),
 z.strictObject({...request,op:z.literal('reload'),confirmed:z.literal(true)}),
 z.strictObject({...request,op:z.literal('interrupt'),confirmed:z.literal(true),execution_id:z.string().regex(/^[a-f0-9]{32}$/)})
]);

function editable(r:RecordJob){
 return !rehearsal&&r.backend==='codex'&&!cancelled(r.id)&&
  (r.pid?inventory(r)?.protocol===1:['awaiting_confirmation','queued'].includes(r.status)||
   r.status==='answered'&&r.context?.restorable||r.status==='interrupted'&&r.context?.workPoint)&&
  ['running','answered','interrupted','awaiting_confirmation','queued'].includes(r.status)&&!r.handoff;
}
function normalized(choice:Selection){
 if(!choice.list_files||!choice.read_file||!choice.write_file)return {...choice,run:'off' as const};
 return choice;
}
function needsConsent(before:Selection,after:Selection){
 return activeNames(after).some(k=>!activeNames(before).includes(k))||
   before.run==='confirm'&&after.run==='allow';
}
function currentTools(r:RecordJob){
 const s=store(),p=toolPolicy(r,s),i=inventory(r);
 const summary=toolSummary(r);
 if(!summary)fail('当前任务不使用交互式工具');
 return {...summary,job_id:r.id,event:r.event,revision:r.revision,assistant_id:r.assistant_id??'default',
  max:maximum(r),search_block:searchBlock(r),previous:p.previous,previous_seconds:p.previous_seconds,review_seconds:p.review_seconds??300,
  defaults:savedDefaults(s,r.assistant_id??'default'),editable:!!editable(r),execution_id:i?.running,
  package_downloads:!!r.context?.appliedCompute?.packages&&summary.effective.run==='allow',
  loopback:!!i?.loopback,memory_gib:i?.memory_gib,execution:!!i?.execution,review:!!i?.review,structured:!!i?.structured,components:i?.components??[],packages:i?.packages??[],
  definitions:boxDefinitions(summary.effective,summary.declared),can_reload:!!(editable(r)&&r.pid&&!i?.running&&
    (r.status==='answered'||r.context?.awaitingInput)&&canRollover(r)&&!r.context?.terminal?.dirty&&!r.context?.terminal?.switching)};
}

// The desk owns the grant. Record it separately from the PTY's task body so a
// late preview or queue write can never overwrite a revocation.
export async function taskTools(input:unknown){
 const q=schema.parse(input),id=q.job_id;
 if(rehearsal)fail('演练模式没有现场工具授权');
 if(q.op==='get'){
  const registry=(await component({action:'list'})).registered;
  const r=read(id);
  return {...currentTools(r),files:[...snapshot(r,{lazy:true}).keys()],registry};
 }
 const receipt=mutate(id,s=>once(s,'desk:tools:'+id,q.operation_id,q,()=>{
  const r=read(id),p=toolPolicy(r,s),i=inventory(r);
  // Reload replaces the terminal and needs its exact state. A grant edits
  // only the separate policy, guarded below by revision and policy version.
  head(s,id,q.op==='reload'?q.expected_version:undefined);
  if(!editable(r)||r.revision!==q.revision||p.version!==q.policy_version)
   fail('授权版本或任务已变化，请刷新后核对。旧终端需要先保存并用新版恢复');
  const assistant=r.assistant_id??'default';
  const next:ToolPolicy={...p};
  if(q.op==='set'||q.op==='reset_default'){
   if(q.op==='reset_default'||q.save_default){
    const defaults=savedDefaults(s,assistant);
    if(defaults.version!==q.default_version)fail('助手默认工具版本已变化，请刷新');
    setLocal(s,defaultsKey(s,assistant),{version:defaults.version+1,choice:q.op==='reset_default'?null:normalized(q.choice)});
   }
   if(q.op==='set'){
    const cap=maximum(r),choice=normalized(q.choice);
    if(toolNames.some(k=>k==='run'?choice.run!=='off'&&cap.run==='off'||choice.run==='allow'&&cap.run==='confirm':choice[k]&&!cap[k]))
     fail('超出助手上限、角色或本次副本范围，未增加授权');
    if(needsConsent(p.choice,choice)){
     if(!q.confirmed)fail('扩大工具权限需要本人确认');
     requireActive(r);
    }
    next.choice=choice;
    next.review_seconds=q.review_seconds??p.review_seconds;
    next.previous=p.choice;next.previous_seconds=p.review_seconds??300;
    next.version++;delete next.reload;
   }
  }else if(q.op==='interrupt'){
   if(!r.pid||!i?.running||i.running!==q.execution_id)fail('这条命令已经结束或编号发生变化');
   next.stop=q.execution_id;
  }else{
   requireActive(r);
   const status=currentTools(r);
   if(!status.can_reload||status.reload?.state==='requested'||status.reload?.state==='preparing')
    fail('请等待本轮结束，核对待批命令、未确认回执和终端控制权后再重载');
   next.reload={operation:q.operation_id,generation:r.generation??0};
  }
  setLocal(s,policyKey(r),next);
  const event={action:q.op,policy_version:next.version,enabled:activeNames(next.choice),run:next.choice.run,
   review_seconds:next.review_seconds??300,operation:q.operation_id};
  const version=append(s,id,'tools.'+q.op,event);
  writeFact(s,id,version,r.generation??0,{kind:'approval',data:event});
  return {ok:true,operation_id:q.operation_id,version,policy_version:next.version};
 }));
 return {...receipt,tools:currentTools(read(id))};
}
