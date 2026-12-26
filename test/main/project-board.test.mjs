import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fixture} from '../qa/fixture.mjs';

const trust='untrusted_worker_output';
const stamp=expected_version=>({expected_version,operation_id:randomUUID()});
const note=(job_id,kind,summary,to_job_id)=>({op:'post',job_id,kind,summary,operation_id:randomUUID(),
 ...(to_job_id?{to_job_id}:{})});

async function project(t){
 const f=await fixture(`
  export {action} from './src/interfaces/actions.ts';
  export {localWorkspace} from './src/application/workspaces.ts';
  export {takeAutoStarts} from './src/permissions/auto-start.ts';
  export {fileRecord} from './src/storage/history.ts';
  export {purgeRecord} from './src/application/history.ts';
 `);
 t.after(f.close);
 const a=f.api,root=fs.mkdtempSync(path.join(path.dirname(f.tmp),'relay-board-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5}));
 const folder=path.join(root,'project');
 fs.mkdirSync(folder);
 fs.writeFileSync(path.join(folder,'seed.txt'),'host-only seed');
 const {destination}=a.localWorkspace({op:'list'}).sites.find(p=>p.provider==='demo');
 const save=(bundle='sample',version=0)=>a.localWorkspace({op:'save',folder,bundle,provider:'demo',
  destination,assistant_id:'default',access:'write',mode:'auto',...stamp(version)});
 save();
 function task(bundle='sample',version=1,started=true){
  const {job_id}=a.localWorkspace({op:'use',bundle,task:'Check the project',...stamp(version)});
  const [r]=a.takeAutoStarts();
  assert.equal(r.id,job_id);
  if(started){r.status='answered';a.persist(r)}
  return job_id;
 }
 const send=input=>a.action('worker_queue',input);
 const board=(job_id,after_cursor=0,limit=50)=>send({op:'board',job_id,after_cursor,limit});
 return {a,save,task,send,board,folder};
}

test('项目短摘要按游标读取，定向仅双方可见，重开存储和重复提交不新建消息',async t=>{
 const {a,task,send,board}=await project(t);
 const one=task(),two=task('sample',1,false),three=task();
 const initial=a.read(two);
 assert.equal(initial.status,'awaiting_confirmation');
 const first=note(one,'progress','Ready to review');
 const p=await send(first);
 assert.ok(p.id&&Number.isSafeInteger(p.cursor)&&p.cursor>0);
 assert.equal(p.content_trust,trust);
 const q=await send(note(two,'question','Which field?',one));
 const h=await send(note(one,'handoff','Use priority',two));
 const d=await send(note(two,'done','Integrated'));
 assert.ok(p.cursor<q.cursor&&q.cursor<h.cursor&&h.cursor<d.cursor);
 a.closeStorage();
 assert.deepEqual(await send(first),p);
 await assert.rejects(send({...first,summary:'Different'}));
 await assert.rejects(send({...first,to_job_id:three}));
 for(const id of [one,two]){
  const page=await board(id,0,2);
  assert.equal(page.content_trust,trust);
  assert.equal(page.has_more,true);
  assert.equal(page.next_cursor,q.cursor);
  const tail=await board(id,page.next_cursor,2);
  assert.equal(tail.has_more,false);
  assert.equal(tail.next_cursor,d.cursor);
  assert.deepEqual((await board(id,tail.next_cursor)).items,[]);
  const rows=[...page.items,...tail.items];
  assert.deepEqual(rows.map(r=>r.id),[p.id,q.id,h.id,d.id]);
  assert.deepEqual(rows.map(r=>r.kind),['progress','question','handoff','done']);
  assert.deepEqual(rows.map(r=>r.summary),['Ready to review','Which field?','Use priority','Integrated']);
  assert.deepEqual(rows.map(r=>[r.from_job_id,r.to_job_id]),[[one,undefined],[two,one],[one,two],[two,undefined]]);
  for(const row of rows){
   assert.equal(row.bundle,'sample');
   assert.equal(row.content_trust,trust);
   assert.ok(row.at);
   assert.deepEqual(Object.keys(row).filter(k=>!['id','cursor','bundle','from_job_id','to_job_id','kind','summary','at','content_trust'].includes(k)),[]);
  }
  assert.deepEqual((await send({op:'list',job_id:id})).queue,[]);
 }
 assert.equal(a.read(two).event,initial.event);
 assert.equal(a.read(two).status,initial.status);
 const outsider=await board(three,0,2);
 assert.deepEqual(outsider.items.map(r=>r.id),[p.id,d.id]);
 assert.equal(outsider.has_more,false);
});

test('项目留言拒绝空白、控制字符、超长、凭据及伪造来源，失败不入板',async t=>{
 const {task,send,board}=await project(t);
 const id=task(),post=note(id,'progress','x'.repeat(240));
 for(const summary of ['','  ','one\ntwo','one\rtwo','x\0y','x\ty','x\x7fy','x\u2028y','x\u202ey','x'.repeat(241),
   'api_key = "'+randomUUID().slice(0,16)+'"']){
  await assert.rejects(send({...post,summary}));
 }
 for(const patch of [{operation_id:undefined},{kind:'send'},{from_job_id:randomUUID()},{bundle:'forged'},
    {message:'not an instruction'},{delivery:'auto'},{to_job_id:randomUUID()}]){
  await assert.rejects(send({...post,...patch}));
 }
 await assert.rejects(board(id,-1));
 await assert.rejects(board(id,0,0));
 await assert.rejects(board(id,0,51));
 assert.deepEqual((await board(id)).items,[]);
 await send(post);
 assert.equal((await board(id)).items[0].summary,post.summary);
});

test('同一目录的不同工作区互相隔离，受限副本及站点或助手不符的任务不能收发',async t=>{
 const {a,save,task,send,board}=await project(t);
 const from=task();
 await send(note(from,'progress','Local only'));
 save('other');
 const other=task('other');
 assert.deepEqual((await board(other)).items,[]);
 await assert.rejects(send(note(from,'handoff','Blocked',other)));
 for(const patch of [
  r=>{r.provider=r.job.provider='elsewhere';r.job.approved_providers=['elsewhere']},
  r=>{r.context.destination='f'.repeat(64)},
  r=>{r.assistant_id=r.job.assistant_id='another'},
  r=>{r.job.selected_files=[{file:'seed.txt'}]},
  r=>{r.context.included=['seed.txt']},
  r=>{r.context.inheritance={scope:['seed.txt']}},
  r=>{r.job.classification='public'}
 ]){
  const id=task(),r=a.read(id);
  patch(r);
  a.persist(r);
  await assert.rejects(send(note(from,'handoff','Blocked',id)));
  await assert.rejects(send(note(id,'progress','Blocked')));
  await assert.rejects(board(id));
 }
 const archived=task();
 const earlier=note(archived,'progress','Before filing',from);
 await send(earlier);
 assert.equal((await board(from)).items.length,2);
 a.transaction(s=>a.fileRecord(s,archived,'archive'));
 await assert.rejects(board(archived));
 await assert.rejects(send(earlier));
 assert.deepEqual((await board(from)).items.map(r=>r.summary),['Local only']);
 await assert.rejects(send(note(from,'question','Blocked',archived)));
});

test('同一工作区内不同的实际访问级别和工具授权不共享摘要',async t=>{
 const {a,task,send,board}=await project(t);
 const full=task();
 await send(note(full,'progress','Writer only'));
 const limited=task(),r=a.read(limited);
 r.job.file_access='read';
 a.persist(r);
 assert.deepEqual((await board(limited)).items,[]);
 await assert.rejects(send(note(full,'question','Blocked',limited)));
 await send(note(limited,'progress','Reader only'));
 assert.deepEqual((await board(full)).items.map(x=>x.summary),['Writer only']);
 const changed=a.read(full);
 changed.context.toolDefaults={list_files:true,read_file:false,write_file:false,run:'off',web_search:false};
 a.persist(changed);
 await assert.rejects(board(full));
 await assert.rejects(send(note(full,'progress','Blocked')));
});

test('保存新版本、撤权同名重建和目录替换不复用旧板或旧操作回执',async t=>{
 const {a,save,task,send,board,folder}=await project(t);
 const old=task(),post=note(old,'question','Old');
 await send(post);
 save('sample',1);
 const current=task('sample',2);
 await assert.rejects(board(old));
 await assert.rejects(send(post));
 assert.deepEqual((await board(current)).items,[]);
 await assert.rejects(send(note(current,'question','Blocked',old)));
 await send(note(current,'done','New'));
 a.localWorkspace({op:'revoke',bundle:'sample',...stamp(2)});
 await assert.rejects(board(current));
 save('sample',3);
 const fresh=task('sample',4);
 assert.deepEqual((await board(fresh)).items,[]);
 await assert.rejects(send(note(current,'handoff','Blocked',fresh)));
 fs.renameSync(folder,folder+'-original');
 fs.mkdirSync(folder);
 fs.writeFileSync(path.join(folder,'seed.txt'),'replacement');
 await assert.rejects(board(fresh));
 await assert.rejects(send(note(fresh,'done','Blocked')));
});

test('合成会话清除后收发记录均级联删除，旧游标仍能读取后续留言',async t=>{
 const {a,task,send,board}=await project(t);
 const keep=task(),other=task();
 const p=await send(note(keep,'progress','Retain'));
 await send(note(other,'progress','Sender'));
 await send(note(other,'question','Outgoing',keep));
 const directed=note(keep,'handoff','Incoming',other);
 const last=await send(directed);
 assert.equal((await board(keep)).items.length,4);
 const stopped=a.read(other);
 stopped.status='completed';
 a.persist(stopped);
 assert.equal(a.purgeRecord(other,a.read(other).event).bucket,'purged');
 assert.deepEqual(a.store().db.prepare('SELECT id FROM project_notes').all().map(r=>r.id),[p.id]);
 await assert.rejects(send(directed));
 a.closeStorage();
 const fresh=await send(note(keep,'done','New'));
 assert.ok(fresh.cursor>last.cursor);
 assert.deepEqual((await board(keep,last.cursor)).items.map(r=>r.id),[fresh.id]);
});
