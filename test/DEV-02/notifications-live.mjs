// Run after building. Set RELAY_TEST_PLUGIN to exercise an isolated bundle.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {sandbox,desk,mcp,until} from '../demo/helpers.mjs';

test('离线演练工作台按 MCP 事件号读取通知，接管归还和重启均可接续',async t=>{
 const env=sandbox(t),{post,stop,server}=await desk(t,env);
 const call=await mcp(t,env,server);
 const task='测试任务正文 7 8 9';
 const {job_id:id}=await call('worker_spawn',{task,role:'general',classification:'public',
  provider:'xingchi',approved_providers:['xingchi'],model:'gpt-6.3-astra',workspace:'isolated-copy',
  tools:['filesystem','shell'],expected_version:0,operation_id:randomUUID()});
 const request=(after_event=0)=>({action:'local_notifications',job_id:id,after_event});
 const read=after=>post('action',request(after));
 const kinds=page=>page.events.flatMap(e=>e.notifications.map(n=>n.kind));
 const initial=await read(0);
 assert.deepEqual(kinds(initial),['task.created','approval.required']);
 await post('action',request(-1),400);
 const meta=await post('detail',{id});
 assert.equal(initial.last_event,meta.event);
 await post('confirm',{id,revision:meta.revision});
 await until(async()=>kinds(await read(initial.last_event)).includes('answer.ready'));
 const answer=await post('detail',{id});
 assert.equal(answer.reply,1);
 assert.ok(kinds(await read(initial.last_event)).includes('files.changed'));
 await call('worker_verify',{op:'record',job_id:id,expected_version:answer.event,
  operation_id:randomUUID(),commands:['node --test'],scope:['summary.md']});
 assert.deepEqual(kinds(await read(answer.event)),['tests.recorded']);
 const owner=randomUUID();
 const {generation}=await post('control',{id,owner,op:'acquire'});
 await until(async()=>kinds(await read(answer.event)).includes('control.acquired'));
 await post('control',{id,owner,generation,op:'release'});
 await until(async()=>kinds(await read(answer.event)).includes('control.released'));
 await call('worker_close',{job_id:id});
 await until(async()=>kinds(await read(answer.event)).includes('resource.released'));
 const page=await read(initial.last_event);
 const full=await call('worker_events',{job_id:id,after_event:initial.last_event});
 assert.deepEqual(page.events,full.events.map(({job_id,event,at,phase,kind,notifications})=>
  ({job_id,event,at,phase,kind,notifications})));
 assert.equal(page.last_event,full.last_event);
 assert.ok(!JSON.stringify(page).includes(task));
 assert.ok(!JSON.stringify(page).includes('summary.md'));
 assert.ok(!JSON.stringify(page).includes('node --test'));
 assert.equal(kinds(page).filter(n=>n==='answer.ready').length,1);
 await stop();
 const reopened=await desk(t,env);
 assert.deepEqual(await reopened.post('action',request(initial.last_event)),page);
 assert.deepEqual(await reopened.post('action',request(page.last_event)),
  {job_id:id,last_event:page.last_event,events:[]});
});
