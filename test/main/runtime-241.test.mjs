import test from 'node:test';
import {applyPatch} from 'diff';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fixture} from '../qa/fixture.mjs';

async function setup(t){
 const f=await fixture(`
  export {interactiveRelay} from './src/relay.ts';
  export {clientFor,observeSdk} from './src/gateway.ts';
  export * from './src/context/sdk.ts';
  export {usageDetails} from './src/interfaces/usage.ts';
  export {responsePolicy} from './src/config/response-policy.ts';
  export {shared,MemoryCircuits} from './src/transport/circuit.ts';
  export {closeWindows} from './src/transport/window.ts';
  export {runtime} from './src/transport/retry.ts';`);
 const a=f.api;
 t.after(()=>{a.closeWindows();a.shared.close();f.close()});
 fs.mkdirSync(a.state,{recursive:true});
 const settings=policy=>fs.writeFileSync(path.join(a.state,'scheduler.json'),JSON.stringify({sites:{demo:policy}}));
 const clock={...a.runtime,circuits:new a.MemoryCircuits()};
 const record=values=>a.create(randomUUID(),a.jobInput.parse({
  task:'仅用合成材料',classification:'public',provider:'demo',approved_providers:['demo'],...values
 }),'demo',new Map());
 const client={apiKey:'synthetic-only',baseURL:'https://example.invalid/v1'};
 const round=(r,report,cli='high',hooks={})=>a.interactiveRelay(r,client,new AbortController().signal,{
  clock,request:async()=>new Response('data: '+JSON.stringify({type:'response.completed',response:{
   status:'completed',reasoning:{effort:report},usage:{input_tokens:2,output_tokens:1,total_tokens:3},
   output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'已完成'}]}]
  }})+'\n\n'),...hooks
 })({headers:{},body:Buffer.from(JSON.stringify({model:'sim',stream:true,store:false,reasoning:{effort:cli},
   input:[{role:'user',content:'hello world'}]})).toString('base64')});
 return {a,record,settings,round};
}
function readPair(id,path,output){
 return [{type:'function_call',name:'read_file',call_id:id,arguments:JSON.stringify({path})},
  {type:'function_call_output',call_id:id,output}];
}
test('SDK 仅缩写发送副本中相邻且完整相同的旧读取，保留编号、原文与最后一次正文',async t=>{
 const {a}=await setup(t);
 const reads=a.sdkReads(),text='文本🌷'.repeat(120);
 const pairs=['one','two','three'].flatMap(id=>readPair(id,'src/a.ts',reads.result(id,'src/a.ts',Buffer.from(text))));
 const original=structuredClone(pairs),sent=reads.project(pairs);
 assert.deepEqual(pairs,original);
 assert.deepEqual(sent.map(x=>x.call_id),pairs.map(x=>x.call_id));
 assert.deepEqual(sent.filter(x=>x.type==='function_call'),pairs.filter(x=>x.type==='function_call'));
 assert.equal(sent[1].output,'Same as next read.');
 assert.equal(sent[3].output,sent[1].output);
 assert.equal(sent[5].output,text);
 assert.deepEqual(reads.project(pairs),sent);
 reads.reset();
 assert.deepEqual(reads.project(pairs),original);
});
test('SDK 不缩写跨写入、异文件、脱敏、截断、缺失或不匹配的回执',async t=>{
 const {a}=await setup(t);
 const text='sample'.repeat(60);
 for(const mode of ['different','masked','truncated','file','write','unknown','duplicate','wrong-id','wrong-path','invalid','short','error','explicit']){
  const reads=a.sdkReads(),path=mode==='file'?'b':'a';
  const bytes=Buffer.from(mode==='truncated'?'x'.repeat(32001):mode==='short'?'ok':text);
  const source=mode==='invalid'?Buffer.concat([bytes,Buffer.from([255])]):bytes;
  const first=readPair('A','a',reads.result('A','a',source));
  const second=readPair('B',path,reads.result(mode==='unknown'?undefined:'B',path,
   mode==='different'?Buffer.from('changed'):source));
  if(mode==='masked')first[1].output=second[1].output='unavailable'.repeat(20);
  if(mode==='write')first.push({type:'function_call',name:'write_file',call_id:'w'},{type:'function_call_output',call_id:'w',output:'ok'});
  if(mode==='duplicate')first.unshift({...second[1]});
  if(mode==='wrong-id')second[1].call_id='bad';
  if(mode==='wrong-path')second[0].arguments='{"path":"other"}';
  if(mode==='error')first[1].status='failed';
  if(mode==='explicit')first[0].arguments='{"path":"a","full":true}';
  const input=[...first,...second],before=structuredClone(input);
  assert.deepEqual(reads.project(input),before,mode);
 }
});
test('SDK 写入已确认且能从新正文还原时，旧读取用反向差异，写入参数保持原样',async t=>{
 const {a}=await setup(t);
 const before=Array.from({length:450},(_,i)=>'第'+i+'行 🌲\r\n').join('')+'end';
 const after=before.replace('第238行','已编辑一行');
 const prefix='Earlier version. Reverse diff from next full read:\n';
 for(const mode of ['ok','unknown','uncertain','masked','bad-path','different','invalid','truncated','large-diff','duplicate']){
  const reads=a.sdkReads(),path='a.ts',old=mode==='truncated'?before.repeat(12):before;
  const value=mode==='large-diff'?'y\n'.repeat(3000):after;
  const first=readPair('R1',path,reads.result('R1',path,Buffer.from(old)));
  const write=[{type:'function_call',name:'write_file',call_id:'W',arguments:JSON.stringify({path,text:value})},
   {type:'function_call_output',call_id:'W',output:'ok'}];
  if(mode!=='unknown')reads.written('W',path,value);
  if(mode==='uncertain')write[1].output='failed';
  if(mode==='masked')first[1].output=before.replace('238','***');
  if(mode==='bad-path')write[0].arguments=JSON.stringify({path:'b.ts',text:value});
  if(mode==='invalid')write[0].arguments='{}';
  if(mode==='duplicate')write.push({...write[1]});
  const latest=readPair('R2',path,reads.result('R2',path,Buffer.from(mode==='different'?value+'!':value)));
  const input=[...first,...write,...latest],copy=structuredClone(input),sent=reads.project(input);
  assert.deepEqual(input,copy);
  if(mode!=='ok'){assert.deepEqual(sent,copy,mode);continue}
  assert.ok(sent[1].output.startsWith(prefix));
  assert.equal(applyPatch(sent.at(-1).output,sent[1].output.slice(prefix.length),{autoConvertLineEndings:false}),before);
  assert.ok(Buffer.byteLength(sent[1].output)<Buffer.byteLength(before)/10);
  assert.deepEqual(sent.slice(2),copy.slice(2));
  assert.equal(sent[1].call_id,'R1');
 }
});

test('SDK 文件原文与差异提示相同也能独立区分，原文标记只剥一层',async t=>{
 const {a}=await setup(t);
 const path='a.ts',literal='Literal file contents follow:\n';
 const b=Array.from({length:400},(_,i)=>'row '+i+'\n').join('');
 function project(old){
  const reads=a.sdkReads();
  const first=readPair('1',path,reads.result('1',path,Buffer.from(old)));
  const write=[{type:'function_call',name:'write_file',call_id:'2',arguments:JSON.stringify({path,text:b})},
   {type:'function_call_output',call_id:'2',output:'ok'}];
  reads.written('2',path,b);
  const last=readPair('3',path,reads.result('3',path,Buffer.from(b)));
  const input=[...first,...write,...last],copy=structuredClone(input),sent=reads.project(input);
  assert.deepEqual(input,copy);
  return sent;
 }
 const delta=project(b.replace('row 190','edited'))[1].output;
 assert.match(delta,/^Earlier version\. Reverse diff/);
 for(const text of [delta,'Same as next read.',literal+delta,literal+literal]){
  const r=a.sdkReads(),first=readPair('a',path,text);
  assert.equal(r.project(first)[1].output,literal+text);
  assert.equal(project(text)[1].output,literal+text);
  assert.equal(first[1].output,text);
 }
});

test('SDK 长文先检查完整正文，再按字符边界续读，换版或跨文件拒绝拼接',async t=>{
 const {a}=await setup(t),reads=a.sdkReads();
 const raw='x'.repeat(31999)+'🙂'+'中文\n✨'.repeat(18000);
 const data=Buffer.from(raw);
 let checked=0;
 reads.checkFile(text=>{assert.equal(text,raw);checked++;return text});
 let cursor=null,joined='',first;
 for(let i=0;i<12;i++){
  const page=reads.result('read'+i,'a',data,cursor);
  assert.ok(page.length<=32000&&page.isWellFormed());
  const m=/^File page\. truncated=(true|false) next_cursor=([0-9a-f-]+|null)\n/.exec(page);
  assert.ok(m);
  joined+=page.slice(m[0].length);
  if(m[1]==='false'){assert.equal(m[2],'null');break}
  cursor=m[2];
  first??=cursor;
 }
 assert.equal(joined,raw);
 assert.ok(checked>=3);
 const changed=/^File page\. changed or expired/;
 assert.match(reads.result('other','b',data,first),changed);
 const updated=Buffer.from(raw.slice(0,-1)+'Y');
 assert.match(reads.result('change','a',updated,first),changed);
 reads.reset();
 assert.match(reads.result('expired','a',data,first),changed);
 reads.checkFile(text=>{assert.equal(text,raw);return 'filtered'});
 assert.equal(reads.result('safe','a',data),'filtered');
});

test('SDK 严格冲突保留脱敏回执，JSON 和 SSE 均不重试、不交付工具',async t=>{
 const {a,record,settings}=await setup(t);
 settings({effort_policy:'strict'});
 const key='synthetic-sdk-secret';
 const clock={...a.runtime,circuits:new a.MemoryCircuits()};
 for(const stream of [false,true]){
  const r=record({effort:'high'});
  let sends=0,commits=0;
  const response={status:'completed',reasoning:{effort:'low'},output:[
   {type:'message',role:'assistant',content:[{type:'output_text',text:'可复核 '+key}]},
   {type:'function_call',call_id:'synthetic',name:'read_file',arguments:'{"file":"never-retain"}'}
  ]};
  const client=a.clientFor('demo',key,async()=>{
   sends++;
   return stream?new Response('data: '+JSON.stringify({type:'response.completed',response})+'\n\n',
    {headers:{'content-type':'text/event-stream'}}):Response.json(response);
  },clock);
  const effort=a.sdkEffortReceipt(r);
  const detach=a.observeSdk(client,{effort,diagnostic:message=>a.note(r,message),committed:()=>commits++});
  try{
   await assert.rejects(client.responses.create({model:'sim',input:'offline',store:false,stream,
    reasoning:{effort:'high'},tools:[{type:'function',name:'read_file',parameters:{type:'object'}}]}));
   assert.equal(sends,1);
   assert.equal(commits,0);
   const receipt=a.read(r.id);
   assert.equal(receipt.meter.sent_effort,'high');
   assert.equal(receipt.meter.effort,'low');
   assert.equal(receipt.meter.effort_conflict,true);
   assert.match(receipt.partial_text,/可复核/);
   assert.doesNotMatch(receipt.partial_text,/synthetic-sdk-secret|never-retain/);
   effort('high','high',false);
   assert.equal(r.meter.effort_conflict,true);
  }finally{detach()}
 }
});
test('陈旧的严格勾选只约束 SDK，交互默认提醒，CLI 冲突留痕',async t=>{
 const {a,record,settings,round}=await setup(t);
 settings({strict_effort:true});
 assert.equal(a.responsePolicy('demo').strict,true);
 assert.equal(a.responsePolicy('demo').strictCLI,false);
 const r=record({effort:'high',token_budget:2,max_turns:1});
 await round(r,'medium','medium');
 assert.equal(r.meter.effort_conflict,true);
 assert.equal(r.meter.sent_effort,'medium');
 assert.equal(r.meter.effort,'medium');
 await round(r,'high');
 assert.equal(r.meter.effort_conflict,true);
 assert.equal(r.meter.turns,2);
 const u=a.usageDetails(r);
 assert.equal(u.token_policy,'reminder');
 assert.equal(u.tokens.remaining_budget,0);
 assert.equal(u.tokens.total,6);
 assert.equal(a.usageDetails({...r,backend:'sdk'}).token_policy,'reported_usage_limit');
});
test('主动严格设置区分已知不匹配与供应商未上报，未交付答复不运行工具',async t=>{
 const {record,settings,round}=await setup(t);
 settings({effort_policy:'strict'});
 let commits=0,sent=0;
 const focus=record({effort:'high'});
 await assert.rejects(round(focus,'medium','medium',{request:()=>{sent++}}),/已阻止/);
 assert.equal(sent,0);
 const r=record({effort:'high'});
 await assert.rejects(round(r,'medium','high',{committed(){commits++}}),/强度冲突/);
 assert.equal(commits,0);
 assert.equal(r.partial_text,'已完成');
 assert.equal(r.meter.used,3);
 const ok=record({effort:'high'});
 await round(ok,undefined,'high',{committed(){commits++}});
 assert.equal(commits,1);
 assert.equal(ok.meter.effort_conflict,false);
 assert.equal(ok.meter.effort,undefined);
});
