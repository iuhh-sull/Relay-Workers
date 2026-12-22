import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {desk,sandbox,until} from './helpers.mjs';

const version=d=>({id:d.job_id,revision:d.revision,expected_version:d.event});
const preview=d=>({action:'local_rebuild_preview',...version(d)});
const copy=d=>({...version(d),point:d.recovery_files.point});
const changes=(post,d)=>post('action',{action:'local_recovery_files',...copy(d)});
const op=d=>({job_id:d.job_id,operation_id:randomUUID(),expected_version:d.event});
const get=post=>async(id,check)=>until(async()=>{
 const d=await post('detail',{id});
 return check(d)&&d;
});
async function lost(t,changes={}){
 const env=sandbox(t);
 const first=await desk(t,env);
 // These tests exercise manual preview and approval. Do not race the
 // autonomous recovery timer while checking the pre-rebuild event cursor.
 await first.post('action',{action:'local_recovery_policy',op:'save',mode:'manual'});
 const {id}=await first.post('new',{task:'初始统计 13 和 19',provider:'xingchi',
   effort:'persistent',access:'exec',...changes});
 await first.post('confirm',{id,revision:1});
 const done=await get(first.post)(id,d=>d.status==='answered');
 const text='保持同站继续 211 和 31';
 const sent=await first.post('draft',{...op(done),id,text});
 const running=await get(first.post)(id,d=>d.status==='running'&&d.usage.turns===2&&!!d.preview_text);
 assert.equal((await first.post('action',{action:'local_message_receipt',job_id:id,operation_id:sent.operation_id})).state,'accepted');
 await first.stop();
 const next=await desk(t,env);
 const d=await next.post('detail',{id});
 assert.equal(d.status,'interrupted');
 assert.equal(d.rebuild.changed,1);
 assert.equal(d.live,false);
 assert.equal(d.usage.turns,running.usage.turns);
 return {...next,env,d,text,id};
}

test('进程在第二轮流式预览后退出，核对恢复范围、保留原答复及队列，重复确认仅发起一轮',async t=>{
 const {post,id,d,state,text}=await lost(t);
 const initial=await post('action',preview(d));
 assert.equal(initial.provider,'xingchi');
 assert.equal(initial.effort,'persistent');
 assert.equal(initial.generation,0);
 assert.deepEqual(initial.files.map(f=>f.file),['summary.md']);
 assert.match(initial.prompt,/初始统计 13 和 19/);
 assert.ok(initial.prompt.includes(text));
 assert.doesNotMatch(initial.prompt,/合计 242|意外关闭/);
 const dir=path.join(state,'jobs',id);
 assert.ok(!fs.readFileSync(path.join(dir,'progress.enc'),'utf8').includes('summary.md'));
 const old=fs.readFileSync(path.join(dir,'turns','1','files','summary.md'));
 assert.match(old.toString(),/合计 32/);
 const queued=await post('action',{action:'worker_enqueue',...op(d),message:'后续排队 21'});
 await post('rebuild',{...version(d),proof:initial.proof,operation_id:randomUUID()},400);
 const now=await post('detail',{id});
 const info=await post('action',preview(now));
 assert.ok(!info.prompt.includes('后续排队'));
 assert.equal(info.files[0].sha256,initial.files[0].sha256);
 assert.equal(now.usage.turns,2);
 const q={...version(now),proof:info.proof,operation_id:randomUUID()};
 await post('rebuild',{...q,proof:'0'.repeat(64)},400);
 const lookup={action:'local_rebuild_receipt',...q};
 assert.equal((await post('action',lookup)).state,'unknown');
 const receipt=await post('rebuild',q);
 assert.deepEqual(await post('action',lookup),receipt);
 await post('action',{...lookup,proof:'0'.repeat(64)},400);
 await post('action',{action:'local_recovery_files',...copy(d)},400);
 assert.deepEqual(await post('rebuild',q),receipt);
 const result=await get(post)(id,x=>x.status==='answered'||x.status==='failed');
 assert.equal(result.status,'answered',result.error);
 assert.equal(result.reply,2);
 assert.match(result.answer,/合计 242/);
 assert.equal(result.job_id,id);
 assert.equal(result.generation,1);
 assert.equal(result.effort,'persistent');
 assert.equal(result.usage.turns,3);
 assert.equal(result.usage.handoffs,1);
 assert.equal(result.interactions,4);
 assert.equal(result.queue[0].id,queued.message_id);
 assert.deepEqual(fs.readFileSync(path.join(dir,'turns','1','files','summary.md')),old);
 assert.deepEqual(await post('rebuild',q),receipt);
 assert.equal((await post('detail',{id})).usage.turns,3);
});

test('恢复预览后收紧助手权限或副本变化，禁止启动，仍可保留原成果与消息',async t=>{
 const {post,id,d,state}=await lost(t);
 const info=await post('action',preview(d));
 const q={...version(d),proof:info.proof,operation_id:randomUUID()};
 const limit=(version,policy)=>post('action',{action:'local_assistant_ceiling',assistant_id:'default',op:'save',
   expectedVersion:version,operationId:randomUUID(),policy});
 await limit(0,{providers:null,max_access:'read',allow_whole_bundle:false,public_search:false});
 assert.match((await post('rebuild',q,400)).error,/权限/);
 assert.equal((await changes(post,d)).changes[0].file,'summary.md');
 await limit(1,null);
 fs.appendFileSync(path.join(state,'jobs',id,'progress.enc'),'xXxX');
 await post('rebuild',q,400);
 await post('action',preview(d),400);
 await post('action',{action:'local_recovery_files',...copy(d)},400);
 const latest=await post('detail',{id});
 assert.equal(latest.usage.turns,2);
 assert.equal(latest.live,false);
 assert.equal(latest.status,'interrupted');
});

test('达到轮数提醒仍可预览重建，进程重启不重置累计轮数',async t=>{
 const {post,d,id}=await lost(t,{max_turns:2});
 assert.equal(d.rebuild.blocked,undefined);
 assert.equal(d.usage.turns,2);
 const plan=await post('action',preview(d));
 assert.match(plan.proof,/^[a-f0-9]{64}$/);
 const manifest=await changes(post,d);
 assert.equal(manifest.partial,true);
 assert.equal(manifest.changes.length,1);
 const [{file,sha256,status}]=manifest.changes;
 assert.equal(status,'added');
 const request={...copy(d),file,sha256};
 const saved=await post('recovery-file',request);
 assert.match(saved.toString(),/合计 32/);
 for(const change of [{point:'0'.repeat(64)},{sha256:'0'.repeat(64)},{revision:3},
    {file:'../summary.md'},{file:'input.txt'},{expected_version:d.event+1}])
  await post('recovery-file',{...request,...change},400);
 assert.equal((await post('detail',{id})).event,d.event);
 await post('action',{action:'worker_enqueue',...op(d),message:'不要重试'});
 await post('recovery-file',request,400);
 assert.equal((await post('detail',{id})).usage.turns,2);
});
