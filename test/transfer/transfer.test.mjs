// Two synthetic sites, the actual SQLite/vault and terminal relay, no network or host CLI.
import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {build} from 'esbuild';

const root=fs.mkdtempSync(path.resolve('test/transfer/fixture-'));
const profile=path.join(root,'CodexWorkersV2');
const initial=process.env.LOCALAPPDATA;
process.env.LOCALAPPDATA=root;
fs.mkdirSync(profile);
const profileFor=(id,model='fixed',backend='codex')=>({baseURL:'https://'+id+'.invalid/v1',secret:'WORKER_'+id.toUpperCase()+'_KEY',model,backend,effort:'high'});
fs.writeFileSync(path.join(profile,'profiles.json'),JSON.stringify({providers:{
 alpha:profileFor('alpha'),beta:profileFor('beta','alternative'),third:profileFor('third'),sdk:profileFor('sdk','fixed','sdk')
},roles:{general:'本地模拟任务'}}));
let m;
const before=globalThis.fetch;
globalThis.fetch=()=>{throw Error('No network allowed')};
after(()=>{
 m?.closeWindows();m?.shared.close();m?.closeStorage();
 globalThis.fetch=before;delete globalThis.transferTest;
 if(initial===undefined)delete process.env.LOCALAPPDATA;else process.env.LOCALAPPDATA=initial;
 fs.rmSync(root,{recursive:true,force:true});
});

const fixture={
 gateway:`import {connections} from './src/providers/client.ts';
 export const metric=()=>({}),safeEnv=()=>({}),route=j=>j.approved_providers,
 catalog=async()=>[{id:'fixed'}],connect=async id=>{
  globalThis.transferTest.connected.push(id);
  const client={apiKey:'local-fixture',baseURL:'https://'+id+'.invalid/v1'};
  connections.set(client,{id,baseURL:client.baseURL,request:globalThis.transferTest.request});
  return client;
 };`,
 box:`export class Box{
  info(){return {image:'default',image_revision:'image.transfer',available:['codex','codex-code-mode-host']}}
  stage(files){globalThis.transferTest.staged=files}
  ask(q){return globalThis.transferTest.ask(q)}
  collect(){return globalThis.transferTest.staged}
  close(){}
 }`
};
const bundle=path.join(root,'entry.mjs');
await build({
 stdin:{resolveDir:process.cwd(),contents:[
  'application/transfer','attend','state','handoff','limits','orchestration/control'
 ].map(p=>'export * from "./src/'+p+'.ts"').join('\n')+
  '\nexport {jobInput,config,state,save} from "./src/policy.ts";'+
  '\nexport {closeWindows} from "./src/transport/window.ts";'+
  '\nexport {shared} from "./src/transport/circuit.ts";'},
 bundle:true,packages:'external',platform:'node',format:'esm',outfile:bundle,
 plugins:[{name:'fake-sites',setup(b){
  b.onResolve({filter:/\/(gateway|box)\.js$/},a=>path.dirname(path.resolve(a.resolveDir,a.path))===path.resolve('src')?
    {path:path.basename(a.path,'.js'),namespace:'local'}:undefined);
  b.onLoad({filter:/.*/,namespace:'local'},a=>({contents:fixture[a.path],resolveDir:process.cwd()}));
 }}]
});
const url=pathToFileURL(bundle).href;
m=await import(url);
assert.equal(m.state,profile);
const live=globalThis.transferTest={connected:[]};
const list=r=>m.localTransfer({op:'list',job_id:r.id});
const preview=(r,extra={})=>m.localTransfer({op:'preview',job_id:r.id,target:'beta',...extra});
const decision=(p,op='confirm')=>({op,job_id:p.job_id,target:p.target,preview_id:p.preview_id,expected_version:p.version,operation_id:randomUUID()});
const start=id=>m.attend(id,{revision:m.read(id).revision,rows:24,cols:90,write(){}});
const cancel=id=>m.requestStop(id,'cancel',m.read(id).event);
const create=(files,opts={})=>{
 const job=m.jobInput.parse({provider:'alpha',task:'保留原目标',approved_providers:['alpha','beta','sdk'],fallback:true,
  classification:'public',workspace:files?'isolated-copy':'text',tools:files?['filesystem']:[],file_access:files?'read':undefined,
  token_budget:500,max_turns:9,...opts});
 const r=m.create(randomUUID(),job,'alpha',files??new Map());
 r.status='closed';r.error='原站故障不应外发';r.partial_text='未发送片段';
 r.context.userHistory=['原始对话不应外发'];r.summary='原站摘要不应外发';
 r.meter.turns=2;r.meter.used=31;
 m.persist(r);return r;
};
const verify=id=>{const row=m.read(id);return m.transferPreview(row,m.snapshot(row),true)};

test('额度中断只保存原站进度，不创建接力、不查询其他站点',async()=>{
 const original=new Map([['note.txt',Buffer.from('原稿')]]);
 const r=create(original,{file_access:'write'});
 const total=m.listRecords().length;
 r.status='interrupted';
 await m.checkpoint(r,new m.ProviderLimit('quota',80),{collect:async()=>new Map([['note.txt',Buffer.from('进度')]])},original,[]);
 m.persist(r);
 assert.equal(r.result.partial,true);
 assert.equal(m.read(r.id).handoff,undefined);
 assert.equal(m.listRecords().length,total);
 const available=list(r);
 assert.deepEqual(available.candidates.map(c=>c.id),['beta']);
 assert.equal(available.candidates[0].model,'fixed');
 assert.match(available.candidates[0].differences.join(' '),/alternative/);
 assert.equal(available.materials[0].status,'modified');
 assert.equal(preview(r,{files:['note.txt']}).files[0].text,'进度');
 assert.deepEqual(live.connected,[]);
 cancel(r.id);
});

test('授权站点、只读、预算、最小材料及手写进度，拒绝后不能确认，重试只读回执',()=>{
 const r=create(new Map([['one.txt',Buffer.from('已选')],['other.txt',Buffer.from('未选材料')],['data.bin',Buffer.from([0,1])]]));
 assert.throws(()=>preview(r,{target:'third'}));
 assert.throws(()=>preview(r,{target:'sdk'}));
 assert.throws(()=>preview(r,{target:'alpha'}));
 assert.throws(()=>preview(r,{note:'\u202e倒序'}));
 assert.throws(()=>preview(r,{note:'password = simulated'}));
 assert.throws(()=>preview(r,{files:['one.txt','one.txt']}));
 assert.throws(()=>preview(r,{files:['data.bin']}));
 assert.throws(()=>preview(r,{files:['unapproved.txt']}));
 assert.deepEqual(list(r).materials.map(x=>x.file),['one.txt','other.txt']);
 const p=preview(r);
 assert.deepEqual(p.files,[]);
 assert.doesNotMatch(p.prompt,/故障|未发送片段|原始对话|原站摘要|未选材料|other.txt|one.txt/);
 const no=decision(p,'reject'),receipt=m.localTransfer(no);
 assert.equal(receipt.status,'rejected');
 assert.equal(receipt.delivered,false);
 assert.deepEqual(m.localTransfer(no),receipt);
 assert.throws(()=>m.localTransfer(decision(p)));
 assert.throws(()=>m.localTransfer({...no,op:'confirm'}));
 assert.equal(m.read(r.id).handoff,undefined);
 assert.deepEqual(live.connected,[]);
});

test('预览被替换、已过期、原任务取消或有新操作均不发送',()=>{
 const r=create();
 const p=preview(r),newer=preview(r);
 assert.throws(()=>m.localTransfer(decision(p)));
 assert.throws(()=>m.localTransfer({...decision(newer),target:'third'}));
 const now=Date.now;
 try{Date.now=()=>newer.expires_at;assert.throws(()=>m.localTransfer(decision(newer)),/过期/)}
 finally{Date.now=now}
 m.checkpointJob(r.id);
 assert.throws(()=>m.localTransfer(decision(newer)),/变更/);
 const second=create();
 second.status='interrupted';m.persist(second);
 const request=decision(preview(second));
 cancel(second.id);
 assert.throws(()=>m.localTransfer(request));
 assert.ok(list(second).blocked);
 assert.deepEqual(live.connected,[]);
});

test('排除未获准的初始副本文件、过大文本和敏感材料，禁止原站未核对执行',()=>{
 const r=create(new Map([['one.txt',Buffer.from('已选')],['other.txt',Buffer.from('未授权')],
  ['large.txt',Buffer.alloc(96001,65)],['hidden.txt',Buffer.from('password = synthetic')]]));
 r.context.included=['one.txt','large.txt','hidden.txt'];m.persist(r);
 assert.deepEqual(list(r).materials.map(row=>row.file),['one.txt']);
 for(const file of ['large.txt','hidden.txt','other.txt'])assert.throws(()=>preview(r,{files:[file]}));
 r.context.terminal={pending:['fake']};m.persist(r);
 assert.ok(list(r).blocked);assert.throws(()=>preview(r));
 assert.deepEqual(live.connected,[]);
});

test('接力交付前多次复核，变更清单、成果、角色、站点或目标正文均不能沿用授权',async()=>{
 const r=create(new Map(),{file_access:'write'});
 r.result={...m.save(r.id,new Map(),new Map([['out.txt',Buffer.from('版本甲')]]),r.job,[],1),partial:true};
 m.persist(r);
 const file=path.join(m.dir(r.id),'turns','1','files','out.txt');
 const request=decision(preview(r,{files:['out.txt']}));
 fs.writeFileSync(file,'版本乙');
 assert.throws(()=>m.localTransfer(request));
 fs.writeFileSync(file,'版本甲');
 const role=m.config.roles.general;
 try{m.config.roles.general='不同角色';assert.throws(()=>m.localTransfer(request))}
 finally{m.config.roles.general=role}
 const receipt=m.localTransfer(decision(preview(r,{files:['out.txt']})));
 const id=receipt.handoff.id;
 assert.match(verify(id),/版本甲/);
 const site=m.config.providers.beta.baseURL;
 try{m.config.providers.beta.baseURL='https://changed.invalid/v1';await assert.rejects(start(id))}
 finally{m.config.providers.beta.baseURL=site}
 fs.writeFileSync(file,'版本丙');
 await assert.rejects(start(id));
 fs.writeFileSync(file,'版本甲');
 const task=m.read(id);
 task.job.task+='变更';task.revision++;m.persist(task);
 await assert.rejects(start(id));
 assert.deepEqual(live.connected,[]);
 cancel(id);
 assert.ok(!list(r).blocked);
});

test('原站取消、已过期和旧版自动生成的副本都不能从普通确认入口启动',async()=>{
 const r=create();
 r.status='interrupted';m.persist(r);
 const p=preview(r),id=m.localTransfer(decision(p)).handoff.id;
 const now=Date.now;
 try{Date.now=()=>p.expires_at;await assert.rejects(start(id),/过期/)}
 finally{Date.now=now}
 cancel(r.id);
 await assert.rejects(start(id));
 cancel(id);
 const legacy=m.create(randomUUID(),m.jobInput.parse({...r.job,provider:'beta',approved_providers:['beta'],fallback:false}),
  'beta',new Map(),{id:r.id,provider:r.provider});
 await assert.rejects(start(legacy.id));
 cancel(legacy.id);
 assert.deepEqual(live.connected,[]);
});

test('三进程重试同一批准只有一份草稿，其他确认失效，重启后回执稳定',async()=>{
 const r=create();
 const q=decision(preview(r));
 const code='import {localTransfer,closeStorage} from '+JSON.stringify(url)+'; console.log(JSON.stringify(localTransfer('+JSON.stringify(q)+')));closeStorage()';
 const run=async()=>JSON.parse((await promisify(execFile)(process.execPath,['--input-type=module','--eval',code])).stdout);
 const total=m.listRecords().length;
 const receipts=await Promise.all([run(),run(),run()]);
 for(const receipt of receipts)assert.deepEqual(receipt,receipts[0]);
 m.closeStorage();
 assert.deepEqual(m.localTransfer(q),receipts[0]);
 assert.throws(()=>m.localTransfer({...q,operation_id:randomUUID()}));
 assert.equal(m.listRecords().length,total+1);
 assert.equal(m.factsSince(r.id,0,'handoff').length,1);
 assert.equal(m.read(r.id).handoff.id,receipts[0].handoff.id);
 assert.deepEqual(live.connected,[]);
 cancel(receipts[0].handoff.id);
});

test('非额度断流的实时副本尚未回收，只显示获准输入，保留原站队列与终端',()=>{
 const original=new Map([['input.txt',Buffer.from('保存的输入')]]);
 const r=create(original,{file_access:'write'});
 r.status='interrupted';r.pid=process.pid;r.reply=1;
 r.result={...m.save(r.id,original,new Map([['previous.txt',Buffer.from('已过时的上轮内容')]]),r.job,[],1),
  answer:'上轮答复',partial:false};
 r.context.terminal={retryable:true,uncertain:false,pending:[]};
 m.persist(r);
 m.enqueue(r.id,'原站待发消息',randomUUID());
 const options=list(r);
 assert.match(options.candidates[0].differences.join(' '),/实时副本尚未回收/);
 assert.deepEqual(options.materials.map(x=>x.file),['input.txt']);
 assert.throws(()=>preview(r,{files:['previous.txt']}));
 const p=preview(r,{files:['input.txt']});
 assert.equal(p.files[0].text,'保存的输入');
 assert.match(p.differences.join(' '),/实时副本尚未回收/);
 const next=m.localTransfer(decision(p));
 assert.equal(m.read(r.id).pid,process.pid);
 assert.equal(m.messages(r.id).length,1);
 assert.equal(m.messages(next.handoff.id).length,0);
 m.enqueue(r.id,'新增原站消息',randomUUID());
 assert.throws(()=>verify(next.handoff.id));
 cancel(next.handoff.id);cancel(r.id);
});

test('再次中断时必须重新选择目标和材料，只继承原目标与剩余预算',()=>{
 const r=create(new Map([['a.txt',Buffer.from('第一站文件')]]));
 r.context.deadline=Date.now()+60000;m.persist(r);
 const p=preview(r,{files:['a.txt'],note:'仅在第二站可见的说明'});
 const q=decision(p);
 const next=m.read(m.localTransfer(q).handoff.id);
 assert.equal(next.context.deadline,r.context.deadline);
 next.status='closed';next.meter.turns=1;next.meter.used=11;
 next.result={answer:'第二站断流',partial:true};
 m.persist(next);
 assert.equal(list(next).candidates[0].id,'alpha');
 assert.equal(list(next).handoff,undefined);
 const p2=preview(next,{target:'alpha'});
 assert.match(p2.prompt,/保留原目标/);
 assert.doesNotMatch(p2.prompt,/仅在第二站|第二站断流|a\.txt/);
 assert.deepEqual(p2.files,[]);
 assert.throws(()=>m.localTransfer({...q,job_id:next.id,target:'alpha',expected_version:p2.version}));
 const third=m.read(m.localTransfer(decision(p2)).handoff.id);
 assert.equal(m.snapshot(third).size,0);
 assert.equal(third.job.token_budget,458);
 assert.equal(third.job.token_reservation,500);
 assert.equal(third.job.max_turns,6);
 assert.equal(third.context.deadline,r.context.deadline);
 assert.deepEqual(list(r).history.map(item=>item.job_id),[r.id,next.id,third.id]);
 assert.deepEqual(list(third).history.map(item=>item.usage.used),[31,11,0]);
 assert.deepEqual(live.connected,[]);
 cancel(third.id);
});

test('接力保留预留量，不会重新启用已关闭的交互提醒',()=>{
 const r=create(undefined,{token_budget:0,token_reservation:100});
 const next=m.read(m.localTransfer(decision(preview(r))).handoff.id);
 assert.equal(next.job.token_reservation,100);
 assert.equal(next.job.token_budget,0);
});
test('本人确认的范围只有在 Enter 后交给模拟目标站一次，原队列留存，前后结果分站计量',async()=>{
 const r=create(new Map([['one.txt',Buffer.from('已选')],['other.txt',Buffer.from('未选材料')]]),{token_reservation:100});
 r.status='interrupted';r.result={answer:'原站进度',partial:true};m.persist(r);
 m.enqueue(r.id,'不应投递的待发消息',randomUUID());
 const p=preview(r,{files:['one.txt'],note:'第一个步骤已核对'});
 const q=decision(p);
 const receipt=m.localTransfer(q),id=receipt.handoff.id,next=m.read(id);
 assert.equal(receipt.status,'awaiting_confirmation');
 assert.equal(receipt.delivered,false);
 assert.equal(next.job.file_access,'read');
 assert.equal(next.job.token_budget,469);
 assert.equal(next.job.token_reservation,100);
 assert.equal(next.job.max_turns,7);
 assert.equal(next.model,'fixed');assert.equal(next.job.effort,'high');
 assert.deepEqual(next.job.approved_providers,['beta']);
 assert.equal(next.job.fallback,false);
 assert.equal(next.job.bundle,undefined);assert.equal(next.job.selected_files,undefined);
 assert.deepEqual([...m.snapshot(next).keys()],['one.txt']);
 assert.deepEqual(m.messages(id),[]);
 assert.deepEqual(live.connected,[]);
 let sends=0,polls=0;
 const event=value=>'data: '+JSON.stringify(value)+'\n\n';
 live.request=async(url,options)=>{
  sends++;
  const body=JSON.parse(options.body.toString());
  assert.equal(url,'https://beta.invalid/v1/responses');
  assert.equal(body.model,'fixed');
  assert.equal(body.input[0].content,p.prompt);
  assert.match(p.prompt,/第一个步骤已核对/);
  assert.doesNotMatch(p.prompt,/未选材料|other.txt|原站故障|原始对话|未发送片段|不应投递|原站摘要|原站进度/);
  return new Response(event({type:'response.completed',response:{status:'completed',output:[
   {type:'message',role:'assistant',content:[{type:'output_text',text:'目标站答复'}]}],
   usage:{input_tokens:4,output_tokens:3,total_tokens:7}}}));
 };
 live.ask=async input=>{
  if(input.op==='open'){assert.equal(input.confirmedPrompt,p.prompt);return {opened:true}}
  await new Promise(resolve=>setImmediate(resolve));
  if(++polls>80)throw Error('fixture poll timeout');
  if(polls===1)return {request:{headers:{},body:Buffer.from(JSON.stringify({model:'fixed',stream:true,reasoning:{effort:'high'},
   input:[{role:'user',content:p.prompt}]})).toString('base64')}};
  if(m.read(id).status==='answered')fs.writeFileSync(path.join(m.dir(id),'finish'),'');
  return {};
 };
 await start(id);
 const done=m.read(id);
 assert.equal(done.status,'completed',done.error);
 assert.equal(done.compute.revision,'image.transfer');
 assert.deepEqual([...live.staged.keys()],['one.txt']);
 assert.equal(done.result.answer,'目标站答复');
 assert.deepEqual(m.localTransfer(q),receipt);
 await assert.rejects(start(id));
 assert.deepEqual(live.connected,['beta']);assert.equal(sends,1);
 assert.equal(m.messages(r.id)[0].message,'不应投递的待发消息');
 const previous=list(r).history;
 assert.deepEqual(previous.map(row=>[row.provider,row.usage.used,row.answer]),[['alpha',31,'原站进度'],['beta',7,'目标站答复']]);
 assert.deepEqual(list(done).history,previous);
 cancel(r.id);
});
