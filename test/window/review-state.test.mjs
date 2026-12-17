import {test} from 'node:test';
import fs from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {fixture} from '../qa/fixture.mjs';

async function offline(t){
 const fetch=globalThis.fetch;
 const f=await fixture(`
  export {taskTools} from './src/application/tools.ts';
  export {serveDesk} from './src/panel.ts';
  export {toolPolicy} from './src/permissions/live-tools.ts';
  export {config,profileIssue} from './src/policy.ts';
  export {registerSite,changeSite,registryHash} from './src/config/registered.ts';
 `);
 t.after(()=>{globalThis.fetch=fetch;f.close()});
 return f;
}

test('注销后重登切换到持久的地址专用凭据槽，最长编号及短线别名也隔离',async t=>{
 const {api:a}=await offline(t);
 const before='lab-'+'x'.repeat(27);
 const stamp=()=>({operation_id:randomUUID(),expected_hash:a.registryHash()});
 const register=(provider,host)=>a.registerSite({...stamp(),op:'register',provider,baseURL:'https://'+host+'.example.org/v1',model:'test',manual_model:true});
 const remove=provider=>a.changeSite({...stamp(),op:'remove',provider});
 const first=register(before,'one');remove(before);
 const second=register(before,'two');
 assert.notEqual(first.credential_name,second.credential_name);
 assert.match(second.credential_name,/_KEY_[A-F0-9]{16}$/);
 assert.ok(second.credential_name.length<=64);
 const key='registered-sites:v1',{db,vault}=a.store();
 assert.equal(vault.open(key,db.prepare('SELECT value FROM meta WHERE key=?').get(key).value)[0].dedicated,true);
 assert.equal(a.config.providers[before].secret,second.credential_name);
 remove(before);
 const third=register(before.replace('-','_'),'three');
 assert.notEqual(third.credential_name,first.credential_name);
 assert.notEqual(third.credential_name,second.credential_name);
});

test('预览不推进事件、时间或任务正文，撤权和中断按各自版本及命令核对',async t=>{
 const {api:a,make}=await offline(t);
 const r=make(),execution_id='a'.repeat(32);
 r.status='running';r.pid=process.pid;
 r.job={...r.job,workspace:'isolated-copy',tools:['filesystem','shell']};
 r.context.toolRuntime={protocol:1,running:execution_id,ready:true,connected:true,installed:true,declared:['list_files','read_file','write_file','run'],execution:true,structured:false};
 a.persist(r);
 const stamp={job_id:r.id,expected_version:r.event,policy_version:0,revision:r.revision};
 const seen=new Map();
 const body=()=>a.store().db.prepare('SELECT body FROM tasks WHERE id=?').get(r.id).body;
 const original=body();
 for(let n=0;n<4;n++){
  r.preview_text='预览 '+n;a.persistPreview(r);
  assert.equal(a.read(r.id).preview_text,r.preview_text);
  assert.deepEqual(a.previewChanges(seen),[{id:r.id,event:r.event}]);
  assert.deepEqual(a.previewChanges(seen),[]);
 }
 assert.equal(a.read(r.id).event,r.event);assert.equal(a.read(r.id).updated,r.updated);
 assert.equal(original,body());
 assert.equal(a.eventsSince(r.id,r.event).length,0);
 a.enqueue(r.id,'后台新消息');
 const cmd={...stamp,op:'interrupt',confirmed:true,execution_id,operation_id:randomUUID()};
 const reset={...stamp,op:'reset_default',operation_id:randomUUID(),default_version:0};
 assert.equal((await a.taskTools(reset)).tools.defaults.version,1);
 await assert.rejects(a.taskTools({...reset,operation_id:randomUUID()}),/默认工具版本/);
 await assert.rejects(a.taskTools({...cmd,execution_id:'b'.repeat(32)}),/命令已经结束/);
 await assert.rejects(a.taskTools({...stamp,op:'reload',operation_id:randomUUID(),confirmed:true}),/版本冲突/);
 await a.taskTools(cmd);assert.equal(a.toolPolicy(r).stop,execution_id);
 const stop={...stamp,op:'set',confirmed:false,choice:{...a.toolPolicy(r).choice,run:'off'},operation_id:randomUUID()};
 await a.taskTools(stop);assert.equal(a.toolPolicy(r).choice.run,'off');
 await assert.rejects(a.taskTools({...stop,operation_id:randomUUID()}),/授权版本/);
 await assert.rejects(a.taskTools({...stop,revision:r.revision+1,policy_version:1,operation_id:randomUUID()}),/授权版本/);
 const stale={...r,preview_text:'过期预览'};
 r.preview_text=undefined;a.persist(r);a.persistPreview(stale);
 assert.equal(a.read(r.id).preview_text,undefined);assert.deepEqual(a.previewChanges(seen),[]);
});

test('休眠使用任务生效配置，支持 1 分钟与关闭，等待时不改变计时起点',async t=>{
 const {api:a,make}=await offline(t);
 const r=make();r.status='answered';r.result={answer:'ok'};
 r.context.configSnapshot={continuity:{idle:true,idle_minutes:1}};a.persist(r);
 const now=Date.parse(r.updated);
 assert.throws(()=>a.sleepJob(r.id,r.event,now+59999),/休眠/);
 assert.equal(a.read(r.id).updated,r.updated);
 a.sleepJob(r.id,r.event,now+60000);
 assert.equal(a.read(r.id).status,'sleeping');
 const off=make();off.status='answered';off.result={answer:'ok'};
 off.context.configSnapshot={continuity:{idle:false,idle_minutes:1}};a.persist(off);
 assert.throws(()=>a.sleepJob(off.id,off.event,now+70000000),/休眠/);
});

test('continuity.enabled=false 时仍按默认 10 分钟自动休眠',async t=>{
 const {api:a,make}=await offline(t);
 const r=make();r.status='answered';r.result={answer:'ok'};
 r.context.configSnapshot={continuity:{enabled:false}};a.persist(r);
 const now=Date.parse(r.updated);
 assert.throws(()=>a.sleepJob(r.id,r.event,now+599999),/休眠/);
 a.sleepJob(r.id,r.event,now+600000);
 assert.equal(a.read(r.id).status,'sleeping');
});

test('损坏的本机站点配置仍可打开服务，不泄露文件内容且不自动切换模板站点',async t=>{
 const {api:a,url}=await offline(t);
 fs.mkdirSync(a.state,{recursive:true});
 const file=path.join(a.state,'profiles.json');
 for(const [n,data] of ['{"bad":"private-marker"',JSON.stringify({providers:{},roles:5})].entries()){
  fs.writeFileSync(file,data);
  const other=await import(url+'?bad='+n);
  assert.match(other.profileIssue,n?/roles/:/JSON/);
  assert.doesNotMatch(other.profileIssue,/private-marker/);
  assert.deepEqual(other.config.providers,{});
  assert.equal(fs.readFileSync(file,'utf8'),data);
 }
});

test('真实工作台 SSE 通知同一版本的连续预览，详情展示最新片段，清空后正常保存',async t=>{
 const request=globalThis.fetch;
 const {api:a,make,tmp}=await offline(t);
 const r=make();
 r.pid=process.pid;r.status='running';a.persist(r);
 fs.mkdirSync(path.join(tmp,'panel'));
 fs.writeFileSync(path.join(tmp,'panel','index.html'),'offline');
 await a.serveDesk();
 const marker=path.join(a.state,'desk.json');
 for(let i=0;i<100&&!fs.existsSync(marker);i++)await delay(10);
 const desk=JSON.parse(fs.readFileSync(marker));
 assert.equal(desk.entry,path.join(tmp,'server.mjs'));
 const origin='http://127.0.0.1:'+desk.port,base=origin+'/w/'+desk.instance+'/';
 const home=await request(base);
 const headers={origin,'Content-Type':'application/json',cookie:home.headers.get('set-cookie').split(';')[0]};
 const post=async(route,body={})=>{
  const result=await request(base+route,{method:'POST',headers,body:JSON.stringify(body)});
  const data=await result.json();assert.equal(result.status,200,data.error);return data;
 };
 const updates=await request(base+'updates',{headers,signal:AbortSignal.timeout(7000)});
 const reader=updates.body.getReader();
 try{
  await reader.read();
  for(const preview_text of ['第一段','第二段',undefined]){
   r.preview_text=preview_text;a.persistPreview(r);
   const frame=new TextDecoder().decode((await reader.read()).value);
   assert.deepEqual(JSON.parse(frame.split('data: ')[1].split('\n')[0]),{id:r.id,event:r.event});
   const d=await post('detail',{id:r.id});
   assert.equal(d.preview_text,preview_text);assert.equal(d.event,r.event);
  }
  r.pid=undefined;r.status='answered';a.persist(r);
  assert.equal((await post('detail',{id:r.id})).event,r.event);
 }finally{
  await reader.cancel();
  await post('shutdown');
  for(let i=0;i<100&&fs.existsSync(marker);i++)await delay(10);
 }
});
