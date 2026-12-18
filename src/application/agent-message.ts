import {randomUUID} from 'node:crypto';
import {rehearsal} from '../core/variant.js';
import {fail} from '../core/errors.js';
import {projectAccess,requireActive} from '../permissions/active.js';
import {getLocal,setLocal} from '../permissions/live-tools.js';
import {messageWorkspace} from '../permissions/workspaces.js';
import {cancelled} from '../sessions/events.js';
import {messageReceipt,prepareDraft,queue} from '../sessions/queue.js';
import {current} from '../sessions/records.js';
import {store,transaction,type Store} from '../storage/database.js';
import {recordState} from '../storage/history.js';
import {read,type RecordJob} from '../state.js';
import {localReopen} from './reopen.js';
import {reserveUpgrade,takeUpgrades} from './desk-upgrade.js';

const prefix='auto:message:';
type Ticket={
 instance:string,until:number,pid?:number,generation:number,revision:number,reply:number,running:boolean,
 grant:number,mid:string,delivery:string,hash:string,event:number
};
export type AgentInput={r:RecordJob,mid:string,text:string,delivery:string,permitted?:()=>boolean};

function authorize(s:Store,r:RecordJob){
 const c=r.context,t=c?.terminal,w=r.job.bundle&&messageWorkspace(r.job.bundle,c?.workspaceVersion,s);
 if(rehearsal||!w||(w.mode!=='auto'&&w.mode!=='commands')||!c?.workspaceVersion||r.backend!=='codex'||r.from||r.handoff||
    cancelled(r.id)||recordState(s,r.id).bucket!=='main')
  fail('自动追问适用于「自动开始」或「运行命令前问我」的原项目，请检查项目设置');
 if(w.provider!==r.provider||w.destination!==c.destination||w.assistant_id!==(r.assistant_id??'default'))
  fail('工作区助手或站点已更改，请在原任务中继续');
 // A follow-up sends text into this task's copy. Only an import or sync
 // requires the original directory grant to remain continuous.
 requireActive(r,'copy');
 // An active command has a pending receipt while it runs. The live
 // terminal's canSteer checks for an actual conflict before accepting input.
 if(r.limit||r.retry||r.result?.partial||c.approval||t?.halted||t?.uncertain&&r.status!=='running'||t?.switching||t?.dirty||
    !['running','answered','sleeping','completed'].includes(r.status)||
    (r.pid?c.toolRuntime?.terminal!=='desk':r.status!=='completed'&&!c.restorable))
  fail('当前任务无法自动追问，请先核对原终端或恢复状态');
 return w.version;
}

// One explicit follow-up authorizes this exact queue entry only. It never
// grants keyboard access, answers a prompt, or re-arms an older draft.
export function requestAgentMessage(r:RecordJob,text:string,operation:string,expected:number,instance:string,upgrade?:'agent'|'user'){
 if(typeof text!=='string'||!text.trim()||text.length>8000||/[\x00-\x08\x0b-\x1f\x7f]/.test(text)||/^\s*[!/]/.test(text))
  fail('自动追问只接受普通文本。请在本人接管的终端中使用快捷命令');
 if(!operation||!Number.isSafeInteger(expected)||expected!==r.event)fail('请用当前版本和操作编号追问');
 const id=r.id,grant=upgrade==='user'?null:authorize(store(),r);
 if(r.status==='completed'){
  if(queue(store(),id).length)fail('请先核对已保存的队列');
  localReopen({job_id:id,revision:r.revision,expected_version:expected,operation_id:randomUUID()});
  r=read(id);
  if(r.event!==expected+1||r.status!=='sleeping')fail('任务状态已变化，请核对原任务');
 }
 const q={text,operation_id:operation,expected_version:r.event};
 const entry=prepareDraft(id,q,(s,job,draft)=>{
  if(grant!==null&&authorize(s,job)!==grant)fail('项目授权已变化，请刷新');
  if(upgrade)return reserveUpgrade(s,job,instance,grant,draft);
  if(grant===null)fail('请核对终端状态');
  const ticket:Ticket={instance,until:Date.now()+30000,pid:job.pid,generation:job.generation??0,
   revision:job.revision,reply:job.reply??0,running:job.status==='running',grant,
   mid:draft.message_id,delivery:draft.delivery_id,hash:s.vault.digest(text),event:draft.version};
  setLocal(s,prefix+id,ticket);
 });
 return {...messageReceipt(id,operation,q),auto_delivery_requested:entry.fresh,workspace_notice:projectAccess(r).notice};
}

// Claim once, before touching a PTY. If the desk restarts, another window
// takes control or the queue changes, leave the message as an ordinary draft.
export function takeAgentMessages(instance:string,deliver:(item:AgentInput)=>void){
 // The same check is needed after waiting for a reply or staging a large
 // copy. A user submission is already scoped to this copy by the desk.
 const send=({grant,...item}:AgentInput&{grant:number|null})=>{
  const permitted=grant===null?undefined:()=>{
   try{return authorize(store(),item.r)===grant}catch{return false}
  };
  try{deliver({...item,permitted})}catch{/* Leave the draft for review. */}
 };
 takeUpgrades(instance,(s,r,grant)=>{
  if(grant!==null)return authorize(s,r)===grant;
  requireActive(r);
  return true;
 },send);
 const rows=store().db.prepare("SELECT key FROM meta WHERE key GLOB 'auto:message:*' LIMIT 16").all();
 for(const row of rows){
  const key=String(row.key),id=key.slice(prefix.length);
  const item=transaction(s=>{
   const ticket=getLocal<Ticket>(s,key);
   if(!ticket)return;
   s.db.prepare('DELETE FROM meta WHERE key=?').run(key);
   if(ticket.instance!==instance||ticket.until<Date.now())return;
   try{
    const r=current(s,id),first=queue(s,id)[0];
    if(r.pid!==ticket.pid||r.revision!==ticket.revision||(r.generation??0)!==ticket.generation||
       ((r.reply??0)!==ticket.reply&&!(ticket.running&&r.status==='answered'&&r.reply===ticket.reply+1))||
       !first||first.delivery_id||first.id!==ticket.mid||s.vault.digest(first.message)!==ticket.hash||
       s.db.prepare("SELECT 1 FROM events WHERE job=? AND seq>? AND kind GLOB 'message.*' LIMIT 1").get(id,ticket.event)||
       authorize(s,r)!==ticket.grant)return;
    return {r,mid:first.id,text:first.message,delivery:ticket.delivery,grant:ticket.grant};
   }catch{/* Retired task or grant. No input is sent. */}
  });
  if(item)send(item);
 }
}
