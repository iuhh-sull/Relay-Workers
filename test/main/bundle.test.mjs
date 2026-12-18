import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

test('独立产物 · MCP 和工作台跨进程共用版本、助手、事件和待发消息',async t=>{
 const root=fs.mkdtempSync(path.join(import.meta.dirname,'bundle-'));
 const env={RELAY_MCP_PROFILE:'full',PATH:process.env.PATH,LOCALAPPDATA:root,USERPROFILE:root,HOME:root,TMPDIR:root};
 const server=path.resolve(process.env.RELAY_TEST_PLUGIN||'dist/relay-workers','server.mjs');
 fs.mkdirSync(path.join(root,'CodexWorkersV2'),{recursive:true});
 fs.copyFileSync('test/fixtures/profiles.json',path.join(root,'CodexWorkersV2','profiles.json'));
 const desk=spawn(process.execPath,[server,'desk'],{env,cwd:root,stdio:['ignore','ignore','pipe']});
 let diagnostics='';
 desk.stderr.on('data',b=>{diagnostics+=b.toString().split('\n').filter(s=>s.length<220).join('\n')});
 const client=new Client({name:'offline',version:'2'});
 const transport=new StdioClientTransport({command:process.execPath,args:[server],cwd:root,env,stderr:'pipe'});
 t.after(async()=>{
  await client.close();
  if(desk.exitCode===null&&desk.signalCode===null){const end=once(desk,'exit');desk.kill();await end}
  fs.rmSync(root,{recursive:true,force:true});
 });
 const marker=path.join(root,'CodexWorkersV2','desk.json');
 for(let n=0;n<100&&!fs.existsSync(marker)&&desk.exitCode===null;n++)await delay(50);
 assert.ok(fs.existsSync(marker),diagnostics);
 const {port,instance}=JSON.parse(fs.readFileSync(marker));
 const origin='http://127.0.0.1:'+port,base=origin+'/w/'+instance+'/';
 const home=await fetch(base);
 assert.equal(home.status,200);
 assert.match(await home.text(),/助手工作台/);
 const cookie=home.headers.get('set-cookie').split(';')[0];
 const post=async(route,body={},code=200)=>{
  const result=await fetch(base+route,{method:'POST',body:JSON.stringify(body),headers:{origin,cookie,'Content-Type':'application/json'}});
  const data=await result.json();
  assert.equal(result.status,code,data.error);
  return data
 };
 await client.connect(transport);
 const call=async(name,args={})=>{
  const result=await client.callTool({name,arguments:args});
  assert.ok(!result.isError,result.content[0].text.slice(0,180));
  return JSON.parse(result.content[0].text)
 };
 assert.equal((await client.listTools()).tools.length,40);
 assert.equal((await call('assistant_capabilities')).count,106);
 const assistant_id='离线助手';
 await call('assistant_create',{assistant_id,operation_id:randomUUID(),expected_version:0,values:{model_reasoning_effort:'persistent',model_verbosity:'high',model_context_window:100000,model_reasoning_summary:'concise',tool_output_token_limit:4096,hide_agent_reasoning:true,approval_policy:'never'}});
 const {id}=await post('new',{task:'离线任务',provider:'keyruo',assistant_id,role:'general',access:'text'});
 const q={job_id:id};
 const r=await call('worker_status',q);
 assert.equal(r.status,'awaiting_confirmation');assert.equal(r.effort,'persistent');
 assert.equal(r.config_snapshot.version,1);
 assert.deepEqual(r.config_snapshot.cli,{model_verbosity:'high',model_context_window:100000,model_reasoning_summary:'concise',tool_output_token_limit:4096,hide_agent_reasoning:true});
 assert.deepEqual(r.config_snapshot.ignored,['approval_policy']);
 await call('assistant_config',{op:'set',assistant_id,expected_version:1,operation_id:randomUUID(),values:{model_verbosity:'low',model_reasoning_effort:'ultra'}});
 assert.deepEqual((await call('worker_status',q)).config_snapshot,r.config_snapshot);
 const events=await fetch(base+'updates',{headers:{cookie,origin},signal:AbortSignal.timeout(5000)});
 const reader=events.body.getReader();
 try{
  const v={...q,message:'下一条 🧪',operation_id:randomUUID(),expected_version:r.event};
  const first=await call('worker_enqueue',v);
  assert.equal((await call('worker_enqueue',v)).message_id,first.message_id);
  let s='';
  while(!s.includes(id))s+=new TextDecoder().decode((await reader.read()).value);
  const detail=await post('detail',{id});
  assert.equal(detail.queue.length,1);
  assert.equal(detail.queue[0].message,v.message);
  await post('action',{action:'worker_queue',op:'clear',...q,operation_id:randomUUID(),expected_version:detail.event});
  assert.deepEqual((await call('worker_queue',q)).queue,[]);
  await post('action',{action:'local_steer',...q,text:'当前轮',expectedTurnId:'inactive'},400);
  await post('control',{id,op:'acquire',owner:'test'},400);
  assert.equal((await call('worker_cancel',q)).status,'cancelled');
  assert.equal((await post('detail',{id})).status,'cancelled');
  assert.equal((await post('list')).jobs[0].id,id);
  assert.ok(!fs.existsSync(path.join(root,'CodexWorkers')));
 }finally{await reader.cancel()}
});
