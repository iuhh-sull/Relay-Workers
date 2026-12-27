import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {fail,WorkerError} from '../core/errors.js';
import {activeIssue} from '../permissions/active.js';
import {allowedTools} from '../permissions/live-tools.js';
import {checkText} from '../permissions/material.js';
import {projectDirectory} from '../permissions/project-source.js';
import {access} from '../permissions/task.js';
import {boundWorkspace} from '../permissions/workspaces.js';
import {canStreamWorkspace} from '../permissions/writeback.js';
import {cancelled,UUID} from '../sessions/events.js';
import {current} from '../sessions/records.js';
import {once,transaction,type Store} from '../storage/database.js';
import {recordState} from '../storage/history.js';

const job=z.string().regex(UUID);
export const postNote=z.strictObject({
 op:z.literal('post'),job_id:job,to_job_id:job.optional(),
 kind:z.enum(['progress','question','handoff','done']),
 summary:z.string().min(1).max(240),operation_id:z.string().trim().min(1).max(128)
});
export const postMany=postNote.omit({to_job_id:true}).extend({
 op:z.literal('post_many'),
 to_job_ids:z.array(job).min(2).max(8).refine(ids=>new Set(ids).size===ids.length,'接收任务不能重复')
  .meta({uniqueItems:true})
});
export const readBoard=z.strictObject({
 op:z.literal('board'),job_id:job,after_cursor:z.int().nonnegative().optional(),limit:z.int().min(1).max(50).optional()
});
const boardRequest=z.discriminatedUnion('op',[postNote,postMany,readBoard]);
const trust={content_trust:'untrusted_worker_output' as const};
const unavailable='仅同一有效自动工作区、相同权限的整目录任务可使用协作板';

class BoardUnavailable extends WorkerError {}
const localRead=readBoard.omit({op:true});
export function localProjectBoard(raw:unknown){
 const input=localRead.parse(raw);
 try{
  const page=projectBoard({...input,op:'board'});
  if(!('items' in page))fail('协作板读取失败');
  const items=page.items.map(({from_job_id,to_job_id,kind,summary,at})=>
   ({from_job_id,...to_job_id?{to_job_id}:{},kind,summary,at}));
  return {available:true,items,next_cursor:page.next_cursor,has_more:page.has_more,...trust};
 }catch(error){
  if(error instanceof BoardUnavailable)return {available:false};
  throw error;
 }
}

// Only the trusted host publishes notes. Neither a user-supplied bundle nor a
// project label grants access. Derive the audience from the live task again
// on every read and replay. Never put these notes in a PTY or its FIFO.
function audience(s:Store,id:string){
 try{
  const r=current(s,id),j=r.job,ctx=r.context;
  if(!j.bundle||!ctx?.workspaceVersion||r.backend!=='codex'||!r.staged||
     j.selected_files||ctx.included||ctx.inheritance||r.from||r.handoff||
     r.status==='cancelled'||cancelled(id)||recordState(s,id).bucket!=='main')return;
  const w=boundWorkspace(j.bundle,ctx.workspaceVersion);
  if(!w||w.version!==ctx.workspaceVersion||!canStreamWorkspace(w)||
     r.provider!==w.provider||ctx.destination!==w.destination||(r.assistant_id??'default')!==w.assistant_id||
     activeIssue(r,'workspace')||projectDirectory(w.folder).id!==w.identity)return;
  const tools=allowedTools(r);
  if(!tools.read_file||!tools.list_files)return;
  const channel=s.vault.digest(JSON.stringify(['project-board',w.bundle,w.identity,w.version,w.provider,w.destination,
   w.assistant_id,j.classification,access(j),j.network,!!j.command_review,tools]));
  return {channel,bundle:w.bundle};
 }catch{return}
}
const label=(channel:string,id:string,from:string,to:string|null)=>JSON.stringify(['note',channel,id,from,to]);

export function projectBoard(raw:Record<string,unknown>){
 const q=boardRequest.parse(raw);
 if(q.op!=='board'){
  if(!q.summary.trim()||/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(q.summary))fail('摘要须为单行纯文本');
  checkText(q.summary);
  checkText(q.summary.normalize('NFKC'));
 }
 return transaction(s=>{
  const {db,vault}=s,actor=q.job_id;
  const memberInfo=audience(s,actor);
  if(!memberInfo)throw new BoardUnavailable(unavailable);
  const {channel,bundle}=memberInfo;
  if(q.op!=='board'){
   // Recheck the whole audience before returning even a cached receipt.
   const targets=q.op==='post_many'?q.to_job_ids:[q.to_job_id??null];
   for(const to of targets){
    if(to&&(to===actor||audience(s,to)?.channel!==channel))fail(unavailable);
   }
   return once(s,actor,q.operation_id,[q.op,channel,q],()=>{
    const insert=db.prepare('INSERT INTO project_notes(id,channel,sender,recipient,body) VALUES(?,?,?,?,?)');
    const at=Date.now();
    const publish=(to:string|null)=>{
     const id=randomUUID(),body=vault.seal(label(channel,id,actor,to),{kind:q.kind,summary:q.summary,at});
     const row=insert.run(id,channel,actor,to,body);
     return {id,cursor:Number(row.lastInsertRowid)};
    };
    if(q.op==='post')return {...publish(q.to_job_id??null),...trust};
    const receipts=q.to_job_ids.map(to_job_id=>({to_job_id,...publish(to_job_id)}));
    return {receipts,...trust};
   });
  }

  const limit=q.limit??10,after=q.after_cursor??0;
  const rows=db.prepare('SELECT * FROM project_notes WHERE channel=? AND cursor>? AND (recipient IS NULL OR recipient=? OR sender=?) ORDER BY cursor LIMIT ?')
   .all(channel,after,actor,actor,limit+1);
  const visible=new Map([[actor,true]]);
  function member(id:string){
   if(!visible.has(id))visible.set(id,audience(s,id)?.channel===channel);
   return visible.get(id);
  }
  const items=[];
  let next_cursor=after;
  for(const row of rows.slice(0,limit)){
   const id=String(row.id),from=String(row.sender),to=row.recipient===null?null:String(row.recipient);
   next_cursor=Number(row.cursor);
   if(!member(from)||to&&!member(to))continue;
   const note=vault.open<{kind:string,summary:string,at:number}>(label(channel,id,from,to),row.body);
   items.push({id,cursor:next_cursor,bundle,from_job_id:from,...to?{to_job_id:to}:{},...note,...trust});
  }
  return {items,next_cursor,has_more:rows.length>limit,...trust};
 });
}
