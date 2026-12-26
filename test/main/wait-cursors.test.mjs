import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Ajv from 'ajv';
import {build} from 'esbuild';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {fixture} from '../qa/fixture.mjs';

async function clientsFor(t){
 const f=await fixture(`
  export {waitAny} from './src/interfaces/wait.ts';
  export {append} from './src/sessions/events.ts';
  export {purgeRecord} from './src/application/history.ts';
 `);
 const {api,tmp}=f,clients=[];
 t.after(async()=>{
  await Promise.all(clients.map(c=>c.close()));
  f.close();
 });
 const server=path.join(tmp,'server.mjs');
 if(process.env.RELAY_TEST_PLUGIN)fs.copyFileSync(path.resolve(process.env.RELAY_TEST_PLUGIN,'server.mjs'),server);
 else await build({bundle:true,platform:'node',target:'node24',format:'esm',packages:'external',entryPoints:['src/main.ts'],outfile:server});
 fs.mkdirSync(path.join(tmp,'CodexWorkersV2'),{recursive:true});
 fs.copyFileSync(path.join(tmp,'profiles.json'),path.join(tmp,'CodexWorkersV2','profiles.json'));
 async function connect(full){
  const client=new Client({name:'wait-cursors',version:'1'});
  clients.push(client);
  await client.connect(new StdioClientTransport({command:process.execPath,args:[server],cwd:tmp,stderr:'pipe',
   env:{PATH:process.env.PATH,HOME:tmp,USERPROFILE:tmp,APPDATA:tmp,LOCALAPPDATA:tmp,RELAY_MCP_PROFILE:full?'full':''}}));
  const name=full?'worker_wait_any':'worker_wait';
  const tool=(await client.listTools()).tools.find(t=>t.name===name);
  assert.ok(tool.inputSchema.properties.after_events);
  const validate=new Ajv({strict:false,validateFormats:false}).compile(tool.inputSchema);
  async function invoke(tool,args,error,options){
   const res=await client.callTool({name:tool,arguments:args},undefined,options);
   const raw=res.content[0].text;
   assert.equal(!!res.isError,error,raw.slice(0,180));
   if(error||args.after_events||tool!==name)assert.doesNotMatch(raw,/PRIVATE/);
   return JSON.parse(raw);
  }
  return {
   wait(args,error=false,options){
    const input={seconds:1,...args};
    if(!error)assert.ok(validate(input),JSON.stringify(validate.errors));
    return invoke(name,input,error,options);
   },
   events(job_id,after_event,error=false){
    return invoke(full?'worker_events':'worker_inspect',{job_id,after_event,...full?{}:{view:'events'}},error);
   }
  };
 }
 return {f,api,compact:await connect(false),full:await connect(true)};
}

test('多任务事件游标跳过旧终态，逐个推进，并发等待只返回事件元数据',async t=>{
 const {f,api,compact:{wait:compact},full:{wait:full}}=await clientsFor(t);
 const a=f.make('PRIVATE task A'),b=f.make('PRIVATE task B');
 Object.assign(a,{status:'answered',reply:1,result:{answer:'PRIVATE answer'}});
 api.persist(a);
 const job_ids=[a.id,b.id],after_events={[a.id]:a.event,[b.id]:b.event};
 assert.equal((await compact({job_ids})).answer_preview,'PRIVATE answer');
 assert.equal((await full({job_ids})).answer_preview,'PRIVATE answer');
 assert.equal((await compact({job_id:a.id,after_event:0})).answer_preview,undefined);
 const wait=api.waitAny(job_ids,2,undefined,after_events);
 const ctrl=new AbortController(),cancelled=api.waitAny(job_ids,2,ctrl.signal,after_events);
 ctrl.abort();
 await assert.rejects(cancelled,{name:'AbortError'});
 api.enqueue(b.id,'PRIVATE message');
 const next={job_id:b.id,status:b.status,event:api.read(b.id).event,timed_out:false};
 assert.deepEqual(await wait,next);
 for(const call of [compact,full]){
  assert.deepEqual(await call({job_ids,after_events}),next);
  const both={[a.id]:0,[b.id]:0};
  const result=await call({job_ids,after_events:both});
  assert.deepEqual(result,{job_id:a.id,status:a.status,event:a.event,timed_out:false});
  both[result.job_id]=result.event;
  assert.deepEqual(await call({job_ids,after_events:both}),next);
  for(const invalid of [{[a.id]:0},{...both,[randomUUID()]:0},{...both,[a.id]:-1},
   {[a.id]:0,[b.id]:next.event+1},{...both,[a.id]:'PRIVATE value'},{'PRIVATE key':1,[b.id]:0},null,[]]){
   await call({job_ids,after_events:invalid},true);
  }
 }
 await compact({job_id:a.id,after_events},true);
 await compact({job_ids,after_event:0},true);
 after_events[b.id]=next.event;
 assert.deepEqual(await compact({job_ids,after_events}),{job_id:a.id,status:a.status,event:a.event,timed_out:true});
});

test('多任务 stdio 跨页以实际 last_event 续读，按首条未读位置公平唤醒，各自保留本任务诊断',async t=>{
 const {f,api,compact,full}=await clientsFor(t);
 for(const {wait,events} of [compact,full]){
  const a=f.make('PRIVATE A'),b=f.make('PRIVATE B'),job_ids=[b.id,a.id];
  for(const r of [a,b]){
   Object.assign(r,{status:'answered',reply:1,result:{answer:'PRIVATE answer'},
    error:'diagnostic '+r.id,activity:['PRIVATE progress'],partial_text:'PRIVATE partial'});
   api.persist(r);
  }
  const after_events={[a.id]:a.event,[b.id]:b.event},seen={[a.id]:[],[b.id]:[]};
  // Append interleaved events in one transaction. The two task heads are
  // ahead of both the 80-row storage limit and the 6000-byte MCP projection.
  api.transaction(db=>{
   for(let i=0;i<95;i++)for(const id of [a.id,b.id])
    api.append(db,id,'message.queued',{message_id:randomUUID(),message:'PRIVATE message'});
  });
  const initial={...after_events};
  for(let turn=0;turn<20;turn++){
   if(job_ids.every(id=>after_events[id]===api.read(id).event))break;
   const result=await wait({job_ids,after_events});
   const id=result.job_id,other=id===a.id?b.id:a.id;
   if(turn<2)assert.equal(id,turn===0?a.id:b.id);
   assert.deepEqual(result,{job_id:id,event:api.read(id).event,status:'answered',timed_out:false});
   if(turn===0)api.enqueue(a.id,'PRIVATE newer message');
   const page=await events(id,after_events[id]);
   assert.equal(page.job_id,id);
   assert.equal(page.current.error,'diagnostic '+id);
   assert.ok(!JSON.stringify(page).includes(other));
   assert.ok(page.events.length>0&&page.events.length<80);
   assert.ok(page.events.every(row=>row.job_id===id));
   const size=Buffer.byteLength(JSON.stringify(page.events));
   assert.ok(size<=6000,'events bytes '+size);
   assert.equal(page.last_event,page.events.at(-1).event);
   assert.equal(page.has_more,page.last_event<page.current.event);
   if(turn===0)assert.ok(page.last_event<result.event&&result.event<page.current.event);
   seen[id].push(...page.events.map(row=>row.event));
   after_events[id]=page.last_event;
  }
  for(const id of job_ids){
   const end=api.read(id).event;
   assert.deepEqual(seen[id],Array.from({length:end-initial[id]},(_,i)=>initial[id]+i+1));
   const tail=await events(id,after_events[id]);
   assert.deepEqual(tail.events,[]);
   assert.equal(tail.last_event,end);
   assert.equal(tail.has_more,false);
  }
 }
});

test('等待期间清除一个任务会使旧游标失效，保留其他任务的未读事件',async t=>{
 const {f,api,compact,full}=await clientsFor(t);
 for(const {wait,events} of [compact,full]){
  const a=f.make('PRIVATE remain'),b=f.make('PRIVATE remove');
  b.status='closed';api.persist(b);
  const job_ids=[a.id,b.id],after_events={[a.id]:a.event,[b.id]:b.event};
  let removed=false;
  const result=await wait({job_ids,after_events,seconds:3},true,{onprogress(){
   if(removed)return;
   api.purgeRecord(b.id,b.event);
   api.enqueue(a.id,'PRIVATE remaining');
   removed=true;
  }});
  assert.ok(removed);
  assert.match(result.message,/不存在|删除/);
  await events(b.id,b.event,true);
  const pending=await wait({job_ids:[a.id],after_events:{[a.id]:a.event}});
  assert.equal(pending.job_id,a.id);
  const page=await events(a.id,a.event);
  assert.equal(page.events[0].event,a.event+1);
  assert.equal(page.last_event,pending.event);
 }
});

test('超前的游标不能变成已读进度',async t=>{
 const {f,compact,full}=await clientsFor(t);
 const r=f.make('PRIVATE future');
 for(const {events} of [compact,full]){
  const failure=await events(r.id,r.event+1,true);
  assert.match(failure.message,/游标/);
 }
});

test('连续上报的第一项不会挤掉队尾更早出现的未读事件',async t=>{
 const f=await fixture("export {waitAny} from './src/interfaces/wait.ts';");
 t.after(f.close);
 const a=f.make(),b=f.make(),jobs=[a.id,b.id],cursor={[a.id]:a.event,[b.id]:b.event};
 const wait=()=>f.api.waitAny(jobs,1,undefined,cursor);
 f.api.enqueue(a.id,'first');
 f.api.enqueue(b.id,'second');
 const first=await wait();
 assert.equal(first.job_id,a.id);
 cursor[a.id]=first.event;
 f.api.enqueue(a.id,'third');
 const second=await wait();
 assert.equal(second.job_id,b.id);
 cursor[b.id]=second.event;
 assert.equal((await wait()).job_id,a.id);
});
