import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {testTemp} from '../temp.mjs';

test('MCP 只回传短摘和通知，正文与历史按轮分段，原记录完整保留',async t=>{
 const root=testTemp('mcp-feedback-'),server=path.join(root,'server.mjs'),fixture=path.join(root,'fixture.mjs');
 const old=process.env.LOCALAPPDATA;
 process.env.LOCALAPPDATA=root;
 let store;
 const clients=[];
 t.after(async()=>{
  await Promise.all(clients.map(c=>c.close()));
  store?.closeStorage();
  if(old===undefined)delete process.env.LOCALAPPDATA;else process.env.LOCALAPPDATA=old;
  fs.rmSync(root,{recursive:true,force:true});
 });
 const opts={bundle:true,platform:'node',target:'node24',format:'esm',packages:'external'};
 if(process.env.RELAY_TEST_PLUGIN)fs.copyFileSync(path.resolve(process.env.RELAY_TEST_PLUGIN,'server.mjs'),server);
 else await build({...opts,entryPoints:['src/main.ts'],outfile:server});
 await build({...opts,outfile:fixture,stdin:{resolveDir:process.cwd(),contents:[
  "export {create,read,persist,enqueue,closeStorage} from './src/state.ts'",
  "export {jobInput} from './src/policy.ts'",
  "export {agentFeedback} from './src/interfaces/feedback.ts'"
 ].join('\n')}});
 const profiles=JSON.stringify({providers:{fixture:{baseURL:'https://fixture.example.org/v1',
  secret:'RELAY_TEST_FIXTURE',model:'gpt-6.3-astra',backend:'codex'}},roles:{general:'Review the task'}});
 fs.mkdirSync(path.join(root,'CodexWorkersV2'));
 fs.writeFileSync(path.join(root,'CodexWorkersV2','profiles.json'),profiles);
 fs.writeFileSync(path.join(root,'profiles.json'),profiles);
 store=await import(pathToFileURL(fixture));
 const job_id=randomUUID(),ref={job_id};
 const job=store.jobInput.parse({provider:'fixture',approved_providers:['fixture'],task:'工作'.repeat(900),classification:'public'});
 const r=store.create(job_id,job,'fixture',new Map());
 const short='读不到 D 盘，我可以继续核对副本。'.padEnd(239,'中')+'🍓';
 const answer=short+'下一段'+'原文'.repeat(35000)+'尾部';
 Object.assign(r,{status:'answered',reply:3,summary:short,preview_text:'实时预览'.repeat(1000),
  activity:['活动明细'],partial_text:'未完成'.repeat(1000),previous:{reply:2,result:{answer:'上一轮'.repeat(1000)}},
  result:{answer,verified_exit_zero:true,evidence:[{stdout:'执行日志'.repeat(20000)}]}});
 const execution={tool:'run',execution_id:'a'.repeat(32),arguments_sha256:'b'.repeat(64),command:'node --test'};
 r.result.evidence.push({...execution,state:'started'},{...execution,state:'finished',
  result_sha256:'c'.repeat(64),code:1,timeout:false,stdout:'# tests 1\n# pass 0\n# fail 1\n'});
 store.persist(r);
 const env={PATH:process.env.PATH,HOME:root,USERPROFILE:root,LOCALAPPDATA:root};
 async function connect(full){
  const client=new Client({name:'feedback',version:'1'});
  clients.push(client);
  await client.connect(new StdioClientTransport({command:process.execPath,args:[server],cwd:root,stderr:'pipe',
   env:{...env,RELAY_MCP_PROFILE:full?'full':''}}));
  return async(name,args={},error=false)=>{
   const res=await client.callTool({name:'worker_'+name,arguments:args});
   const raw=res.content[0].text;
   assert.equal(!!res.isError,error,raw.slice(0,180));
   assert.ok(raw.length<12000,name+' returned '+raw.length+' characters');
   assert.ok(!/实时预览|活动明细|执行日志/.test(raw),name);
   return JSON.parse(raw);
  };
 }
 const call=await connect(false);
 const wait=await call('wait',ref);
 assert.equal(wait.answer_preview,short);
 assert.equal(wait.answer_page.next_offset,240);
 const status=await call('inspect',ref);
 assert.equal(status.answer_preview,short);
 assert.equal(status.answer_page.has_more,true);
 const cursor=await call('wait',{...ref,after_event:0});
 assert.equal(cursor.answer_preview,undefined);
 const events=await call('inspect',{...ref,view:'events'});
 assert.equal(events.last_event,r.event);
 assert.ok(events.events.some(e=>e.notifications.some(n=>n.kind==='answer.ready')));
 assert.doesNotMatch(JSON.stringify(events),/D 盘|原文/);
 assert.doesNotMatch(JSON.stringify((await call('discover')).jobs),/D 盘|原文/);
 const query={...ref,view:'result'};
 const first=await call('inspect',query);
 assert.equal(first.result.answer,short);
 assert.equal(first.result.verified_exit_zero,true);
 assert.equal(first.answer_page.has_more,true);
 assert.equal(first.previous_result,undefined);
 assert.equal(first.partial_text,undefined);
 assert.equal(first.answer_preview,undefined);
 const more=await call('inspect',{...query,reply:3,offset:first.answer_page.next_offset,limit:3});
 assert.equal(more.result.answer,'下一段');
 assert.equal((await call('inspect',{...query,source:'partial',limit:3})).partial_text,'未完成');
 const previous=await call('inspect',{...query,source:'previous',reply:2,limit:3});
 assert.equal(previous.previous_result.answer,'上一轮');
 assert.equal(previous.result,undefined);
 assert.equal((await call('inspect',{...query,reply:2,offset:240},true)).code,'VERSION');
 await call('inspect',{...query,limit:2001},true);
 const collected=await call('collect',{...ref,op:'inspect'});
 assert.equal(collected.answer,short);
 assert.equal((await call('collect',{...ref,op:'inspect',offset:10})).answer,undefined);
 assert.equal((await call('control',{...ref,op:'handoff',limit:3})).text_page.length,3);
 const legacy=await connect(true);
 const commands=['node --test missing.test.mjs','node --test'];
 for(const out of [await call('inspect',{...ref,view:'verify',commands}),await legacy('review',{...ref,commands})]){
  assert.deepEqual(out.command_issues,[{command_index:0,reason:'missing'},{command_index:1,reason:'failed'}]);
  assert.equal(out.tests_passed,false);
 }
 const ok={command:'first',matched:true,finished:true,stale:false,timeout:false,code:0,summary:'passed'};
 for(const [reason,fields] of Object.entries({
  stale:{stale:true,summary:'failed'},unfinished:{finished:false},unmatched:{matched:false},
  timeout:{timeout:true},failed:{summary:'failed',code:1},nonzero_exit:{code:1},empty:{summary:'empty'},
  truncated:{summary:'truncated'},unknown:{summary:'unknown'},unverified:{timeout:null,summary:'failed'}
 })){
  const report={commands:['first','PRIVATE'],verified_commands:['first'],tests:[ok,
   {...ok,command:'PRIVATE'},{...ok,command:'PRIVATE',...fields,stdout:'PRIVATE'}]};
  const feedback=store.agentFeedback('worker_verify',report,{});
  assert.deepEqual(feedback.command_issues,[{command_index:1,reason}]);
  assert.equal(report.command_issues,undefined);
  assert.equal(store.agentFeedback('worker_review',report,{op:'get'}).command_issues,undefined);
  assert.equal(store.agentFeedback('worker_review',report,{op:'record'}).command_issues,undefined);
 }
 const passed={commands:['first'],verified_commands:['first'],tests:[ok]};
 assert.equal(store.agentFeedback('worker_verify',passed,{}).command_issues,undefined);
 const end=await legacy('result',{...ref,offset:70243,reply:3});
 assert.equal(end.result.answer,'尾部');
 assert.equal(end.answer_page.has_more,false);
 assert.equal(end.answer_page.next_offset,undefined);
 assert.equal((await legacy('wait_any',{job_ids:[job_id]})).answer_preview,short);
 for(let i=0;i<11;i++)store.enqueue(job_id,'消息'+i+'。'+'队列内容'.repeat(250));
 const queue=await call('message',{op:'list',...ref});
 assert.equal(queue.next_offset,10);
 assert.equal(queue.queue_length,11);
 assert.ok(queue.queue.every(m=>m.message.length===100&&m.truncated));
 const tail=await legacy('queue',{...ref,offset:queue.next_offset});
 assert.equal(tail.has_more,false);
 assert.equal(tail.queue.length,1);
 assert.match(tail.queue[0].message,/^消息10。/);
 const saved=store.read(job_id);
 assert.equal(saved.result.answer,answer);
 assert.equal(saved.result.evidence[0].stdout.length,80000);
 const v={answer,reply:3,items:Array.from({length:30},(_,file)=>({file})),offset:0,has_more:false};
 const files=store.agentFeedback('worker_collect',v,{});
 assert.equal(files.next_offset,10);assert.equal(files.items.length,10);assert.ok(files.has_more);
 const paused={...ref,ready:false,awaiting_input:true,reply:3,partial_text:answer};
 const partial=store.agentFeedback('worker_wait',paused,{});
 assert.equal(partial.partial_preview,short);
 assert.equal(partial.answer_preview,undefined);
 assert.equal(partial.answer_page.source,'partial');
 assert.equal(partial.answer_page.next_offset,240);
 assert.doesNotMatch(JSON.stringify(store.agentFeedback('worker_wait',paused,{after_event:3})),/D 盘|原文/);
 for(const name of ['worker_spawn','worker_run','worker_continue','worker_message','worker_close']){
  const feedback=store.agentFeedback(name,{...status,preview_text:answer,result:r.result,previous_result:r.previous.result,
   partial_text:answer,activity:[answer],answer_preview:answer,message_id:'receipt'},{});
  assert.equal(feedback.message_id,'receipt');
  assert.equal(feedback.job_id,job_id);
  assert.doesNotMatch(JSON.stringify(feedback),/D 盘|原文|上一轮|执行日志/);
 }
 const repeated=store.agentFeedback('worker_events',{...ref,current:{event:81},last_event:80,
  events:Array.from({length:80},(_,i)=>({...ref,event:i+1,kind:'task.updated',at:new Date().toISOString(),answer}))},{});
 assert.equal(repeated.last_event,repeated.events.at(-1).event);
 assert.ok(repeated.has_more&&repeated.last_event<80);
 assert.doesNotMatch(JSON.stringify(repeated),/原文/);
 t.diagnostic('worker_wait '+JSON.stringify(wait).length+' characters. Original answer '+answer.length+', stdout 80000.');
});
