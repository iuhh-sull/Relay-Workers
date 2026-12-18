import {randomUUID} from 'node:crypto';
import {rehearsal} from '../core/variant.js';
import {fail} from '../core/errors.js';
import {requireActive} from '../permissions/active.js';
import {getLocal,setLocal} from '../permissions/live-tools.js';
import {workspace} from '../permissions/workspaces.js';
import {cancelled} from '../sessions/events.js';
import {messageReceipt,prepareDraft,queue} from '../sessions/queue.js';
import {current} from '../sessions/records.js';
import {store,transaction,type Store} from '../storage/database.js';
import {recordState} from '../storage/history.js';
import {read,type RecordJob} from '../state.js';
import {localReopen} from './reopen.js';

const prefix='auto:message:';
type Ticket={
 instance:string,until:number,pid?:number,generation:number,revision:number,reply:number,running:boolean,
 grant:number,mid:string,delivery:string,hash:string,event:number
};
export type AgentInput={r:RecordJob,mid:string,text:string,delivery:string};

function authorize(s:Store,r:RecordJob){
 const c=r.context,t=c?.terminal,w=r.job.bundle&&workspace(r.job.bundle,s);
 if(rehearsal||!w||(w.mode!=='auto'&&w.mode!=='commands')||!c?.workspaceVersion||r.backend!=='codex'||r.from||r.handoff||
    cancelled(r.id)||recordState(s,r.id).bucket!=='main')
  fail('自动追问适用于「自动开始」或「运行命令前问我」的原项目，请检查项目设置');
 requireActive(r,'workspace');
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
export function requestAgentMessage(r:RecordJob,text:string,operation:string,expected:number,instance:string){
 if(!text.trim()||text.length>8000||/[\x00-\x08\x0b-\x1f\x7f]/.test(text)||/^\s*[!/]/.test(text))
  fail('自动追问只接受普通文本。请在本人接管的终端中使用快捷命令');
 if(!operation||!Number.isSafeInteger(expected)||expected!==r.event)fail('请用当前版本和操作编号追问');
 const id=r.id,grant=authorize(store(),r);
 if(r.status==='completed'){
  if(queue(store(),id).length)fail('请先核对已保存的队列');
  localReopen({job_id:id,revision:r.revision,expected_version:expected,operation_id:randomUUID()});
  r=read(id);
  if(r.event!==expected+1||r.status!=='sleeping')fail('任务状态已变化，请核对原任务');
 }
 const q={text,operation_id:operation,expected_version:r.event};
 const entry=prepareDraft(id,q,(s,job,draft)=>{
  if(authorize(s,job)!==grant)fail('项目授权已变化，请刷新');
  const ticket:Ticket={instance,until:Date.now()+30000,pid:job.pid,generation:job.generation??0,
   revision:job.revision,reply:job.reply??0,running:job.status==='running',grant,
   mid:draft.message_id,delivery:draft.delivery_id,hash:s.vault.digest(text),event:draft.version};
  setLocal(s,prefix+id,ticket);
 });
 return {...messageReceipt(id,operation,q),auto_delivery_requested:entry.fresh};
}

// Claim once, before touching a PTY. If the desk restarts, another window
// takes control or the queue changes, leave the message as an ordinary draft.
export function takeAgentMessages(instance:string,deliver:(item:AgentInput)=>void){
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
    return {r,mid:first.id,text:first.message,delivery:ticket.delivery};
   }catch{/* Retired task or grant. No input is sent. */}
  });
  if(item)try{deliver(item)}catch{/* A rejected delivery stays in the FIFO for review. */}
 }
}
