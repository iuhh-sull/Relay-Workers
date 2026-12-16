import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {build} from 'esbuild';

const root=fs.mkdtempSync(path.join(tmpdir(),'relay-window-'));
const url=pathToFileURL(path.join(root,'window.mjs')).href;
const now=Date.UTC(2026,11,15);
const win=(limit,windowMs=1000)=>({limit,windowMs});
const one={requests:win(1)};
const folder=()=>path.join(root,randomUUID());
const profile=folder();
const before=globalThis.fetch;
globalThis.fetch=async()=>{throw Error('offline test')};
after(()=>{
 globalThis.fetch=before;
 closeWindows();
 fs.rmSync(root,{recursive:true,force:true});
});
await build({stdin:{resolveDir:process.cwd(),contents:`
 export * from './src/transport/window.ts';
 export {SqliteCircuits} from './src/transport/circuit.ts';`},
 bundle:true,format:'esm',platform:'node',outfile:path.join(root,'window.mjs'),
 define:{'process.env.LOCALAPPDATA':JSON.stringify(profile)},
 plugins:[{name:'temporary-counter',setup(b){
  b.onResolve({filter:/\/policy\.js$/},()=>({path:'policy',namespace:'temp'}));
  b.onLoad({filter:/.*/,namespace:'temp'},()=>({contents:
   'export function fail(message){throw Error(message)}'}));
 }}]});
const {SqliteWindows,SqliteCircuits,reserve,settle,inspect,closeWindows,MAX_WINDOW_MS}=await import(url);
const fresh=(t,dir=folder())=>{
 const store=new SqliteWindows(dir);
 t.after(()=>store.close());
 return store;
};
function accept(ticket){
 assert.equal(ticket.ok,true,JSON.stringify(ticket));
 assert.match(ticket.ticket,/^[0-9a-f-]{36}$/);
 return ticket.ticket;
}
const result=(reasons,nextAt)=>({ok:false,nextAt,reasons});
const child=async (dir,code,owner='SqliteWindows')=>{
 const program='import {SqliteWindows,SqliteCircuits} from '+JSON.stringify(url)+';const db=new '+owner+'('+JSON.stringify(dir)+');'+
  'try{console.log(JSON.stringify('+code+'))}finally{db.close()}';
 const {stdout}=await promisify(execFile)(process.execPath,['--input-type=module','--eval',program],{
  env:{PATH:process.env.PATH,HOME:root,LOCALAPPDATA:root},timeout:15000
 });
 return JSON.parse(stdout);
};
async function allChildren(jobs){
 const outcomes=await Promise.allSettled(jobs);
 const failed=outcomes.find(r=>r.status==='rejected');
 if(failed)throw failed.reason;
 return outcomes.map(r=>r.value);
}

test('未配置只观测近 60 秒，第一次模型查询、重试与未知回执独立计数',()=>{
 const a=accept(reserve('alpha',{},now,40,'responses'));
 const b=accept(reserve('alpha',{},now+1,null,'responses'));
 const c=accept(reserve('alpha',{},now+2,0,'models'));
 const d=accept(reserve('alpha',{},now+3,20,'responses'));
 assert.equal(inspect('alpha',{},now+3).pending,4);
 assert.ok(settle(a,{input_tokens:20,output_tokens:10,input_tokens_details:{cached_tokens:9}},now+10));
 assert.ok(settle(b,undefined,now+11));assert.ok(settle(c,0,now+12));assert.ok(settle(d,null,now+13));
 const view=inspect('alpha',{},now+20);
 assert.deepEqual(JSON.parse(JSON.stringify(view)),{
  provider:'alpha',requests:4,tokens:50,reported:30,estimated:20,unknown:1,cached:9,pending:0,
  requestWindowMs:60000,tokenWindowMs:60000,requestLimit:null,tokenLimit:null,
  byKind:{responses:{requests:3,tokens:50},models:{requests:1,tokens:0}},
  reasons:[],nextAt:null
 });
 assert.equal(inspect('alpha',{},now+60000).requests,3);
 assert.equal(inspect('alpha',{},now+60003).tokens,0);
 assert.equal(inspect('alpha',{tokens:win(50,MAX_WINDOW_MS)},now+60003).tokens,50);
 assert.equal(inspect('beta',{},now+11).requests,0);
});

test('仅请求受限且达到边界即放行，另一站独立，等待不占用名额',t=>{
 const w=fresh(t),p={requests:win(2,50)};
 accept(w.reserve('alpha',p,now,1,'models'));
 accept(w.reserve('alpha',p,now+2,1,'responses'));
 for(let i=3;i<50;i++)assert.deepEqual(w.reserve('alpha',p,now+i,1,'responses'),result(['requests'],now+50));
 assert.equal(w.inspect('alpha',p,now+49).requests,2);
 accept(w.reserve('beta',p,now+49,1,'responses'));
 accept(w.reserve('alpha',p,now+50,1,'responses'));
 assert.deepEqual(w.reserve('alpha',p,now+51,1,'models'),result(['requests'],now+52));
 assert.equal(w.inspect('beta',p,now+51).requests,1);
});

test('仅 Token 受限，跨多个过期点算出能容纳本次估算的最早时间',t=>{
 const w=fresh(t),p={tokens:win(100)};
 for(const [at,n] of [[0,0],[3,4],[5,36],[7,60]])accept(w.reserve('alpha',p,now+at,n,'responses'));
 assert.deepEqual(w.reserve('alpha',p,now+10,0,'models'),result(['tokens'],now+1003));
 assert.deepEqual(w.reserve('alpha',p,now+10,40,'responses'),result(['tokens'],now+1005));
 assert.deepEqual(w.reserve('alpha',p,now+10,41,'responses'),result(['tokens'],now+1007));
 assert.deepEqual(w.reserve('alpha',p,now+10,101,'responses'),result(['estimate'],null));
 assert.deepEqual(w.inspect('alpha',p,now+1000).reasons,['tokens']);
 assert.equal(w.inspect('alpha',p,now+1003).nextAt,null);
 assert.deepEqual(w.reserve('alpha',p,now+1004,40,'responses'),result(['tokens'],now+1005));
 accept(w.reserve('alpha',p,now+1005,40,'responses'));
 assert.equal(w.inspect('alpha',p,now+1005).tokens,100);
});

test('两项同时超限时等较晚窗口，并支持缩小限额后重新计算',t=>{
 const w=fresh(t),p={tokens:win(10,120),requests:win(2,100)};
 accept(w.reserve('alpha',p,now,4,'responses'));
 accept(w.reserve('alpha',p,now+25,6,'responses'));
 const both=result(['requests','tokens'],now+120);
 assert.deepEqual(w.reserve('alpha',p,now+26,1,'responses'),both);
 assert.deepEqual(w.inspect('alpha',p,now+26).reasons,both.reasons);
 assert.equal(w.inspect('alpha',p,now+26).nextAt,both.nextAt);
 assert.deepEqual(w.reserve('alpha',{...p,requests:win(1,100)},now+26,1,'responses'),
  result(['requests','tokens'],now+125));
 assert.deepEqual(w.reserve('alpha',p,now+100,5,'responses'),result(['tokens'],now+145));
 assert.equal(w.inspect('alpha',p,now+120).requests,1);
 assert.equal(w.inspect('alpha',p,now+120).tokens,6);
 accept(w.reserve('alpha',p,now+120,4,'responses'));
});

test('缓存是输入的子集，迟到站点报告替换估算，重复及冲突回执无效',t=>{
 const w=fresh(t),p={tokens:win(100,100)};
 const a=accept(w.reserve('alpha',p,now,95,'responses'));
 const receipt={total_tokens:20,input_tokens:15,output_tokens:5,input_tokens_details:{cached_tokens:12}};
 assert.deepEqual(w.reserve('alpha',p,now+1,10,'responses'),result(['tokens'],now+100));
 assert.ok(w.settle(a,{total_tokens:-5},now+2));
 assert.equal(w.settle(a,undefined,now+3),false);
 assert.equal(w.inspect('alpha',p,now+3).estimated,95);
 assert.ok(w.settle(a,receipt,now+4));
 assert.equal(w.settle(a,receipt,now+5),false);
 assert.equal(w.settle(a,{total_tokens:121},now+6),false);
 const b=accept(w.reserve('alpha',p,now+7,80,'responses'));
 assert.ok(w.settle(b,{prompt_tokens:50,completion_tokens:10,prompt_tokens_details:{cached_tokens:18}},now+8));
 const view=w.inspect('alpha',p,now+9);
 assert.equal(view.reported,80);assert.equal(view.tokens,80);assert.equal(view.cached,30);
 assert.equal(view.estimated,0);assert.equal(view.unknown,0);assert.equal(view.pending,0);
 assert.equal(w.inspect('alpha',p,now+100).tokens,60);
 assert.equal(w.inspect('alpha',p,now+107).tokens,0);
});

test('报告缺失和真实零用量分开；报告晚于滚动期限不挤占新窗口',t=>{
 const w=fresh(t),p={tokens:win(10,100)};
 const a=accept(w.reserve('alpha',p,now,null,'responses'));
 const b=accept(w.reserve('alpha',p,now,undefined,'responses'));
 assert.ok(w.settle(a,{input_tokens:88},now+1));
 assert.ok(w.settle(b,{total_tokens:0},now+2));
 assert.equal(w.inspect('alpha',p,now+2).unknown,1);
 assert.equal(w.inspect('alpha',p,now+2).reported,0);
 assert.ok(w.settle(a,{total_tokens:100},now+120));
 assert.equal(w.inspect('alpha',p,now+120).tokens,0);
 assert.equal(w.inspect('alpha',{tokens:win(10,200)},now+120).tokens,100);
 const c=accept(w.reserve('alpha',p,now+120,8,'responses'));
 assert.ok(w.settle(c,{total_tokens:200},now+121));
 assert.deepEqual(w.reserve('alpha',p,now+122,2,'responses'),result(['tokens'],now+220));
 assert.equal(w.settle(randomUUID(),1,now+122),false);
});

test('并行进程首次打开数据库争用同一最后名额，重启后仍只能认领一个用量回执',async t=>{
 const dir=folder(),p={requests:win(2,200),tokens:win(70,400)};
 const attempts=await allChildren(Array.from({length:8},()=>child(dir,
  'db.reserve("alpha",'+JSON.stringify(p)+','+now+',35,"responses")')));
 const tickets=attempts.filter(r=>r.ok).map(accept);
 assert.equal(new Set(tickets).size,2);
 for(const denied of attempts.filter(r=>!r.ok))assert.deepEqual(denied,result(['requests','tokens'],now+400));
 const results=await allChildren([6,8,13,9].map(n=>child(dir,
  'db.settle('+JSON.stringify(tickets[0])+','+n+','+(now+1)+')')));
 assert.equal(results.filter(Boolean).length,1);
 const reader=fresh(t,dir);
 const after=reader.inspect('alpha',p,now+2);
 assert.equal(after.requests,2);assert.equal(after.pending,1);assert.equal(after.estimated,35);
 assert.equal(after.reported,[6,8,13,9][results.findIndex(Boolean)]);
 reader.close();
 assert.equal(reader.settle(tickets[0],100,now+50),false);
 assert.equal(reader.settle(tickets[1],null,now+60),true);
 assert.equal(reader.inspect('alpha',p,now+61).pending,0);
 assert.equal(reader.inspect('alpha',p,now+200).requests,0);
 assert.equal(reader.inspect('alpha',p,now+200).estimated,35);
 assert.equal(reader.inspect('alpha',p,now+400).tokens,0);
});

test('并行进程同时初始化冷却表和用量表，两个计数均无覆盖',async t=>{
 const dir=folder();
 const jobs=Array.from({length:8},(_,i)=>i%2?
  child(dir,'db.update("alpha",row=>++row.epoch)','SqliteCircuits'):
  child(dir,'db.reserve("alpha",{},'+now+',10,"responses")'));
 const outcomes=await allChildren(jobs);
 assert.deepEqual(outcomes.filter(n=>typeof n==='number').sort(),[1,2,3,4]);
 const observer=fresh(t,dir);
 const view=observer.inspect('alpha',{},now);
 assert.equal(view.requests,4);assert.equal(view.tokens,40);
 const circuits=new SqliteCircuits(dir);t.after(()=>circuits.close());
 assert.equal(circuits.update('alpha',c=>c.epoch),4);
});

test('计数与渠道冷却共用库、独立表，24 小时准时过期，库内只存分类和数字',t=>{
 const dir=folder(),w=fresh(t,dir),circuits=new SqliteCircuits(dir);
 t.after(()=>circuits.close());
 circuits.update('alpha',r=>{r.until=now+20});
 const a=accept(w.reserve('alpha',{},now,5,'responses'));
 w.settle(a,{total_tokens:9,body:'不应落盘的上下文'},now+1);
 const b=accept(w.reserve('alpha',{},now+1,3,'models'));
 assert.equal(circuits.update('alpha',r=>r.until),now+20);
 const p={requests:win(1,MAX_WINDOW_MS)};
 assert.equal(w.inspect('alpha',p,now+MAX_WINDOW_MS-1).requests,2);
 assert.equal(w.inspect('alpha',p,now+MAX_WINDOW_MS).requests,1);
 assert.equal(w.settle(b,{total_tokens:2},now+1+MAX_WINDOW_MS),false);
 accept(w.reserve('beta',{},now+1+MAX_WINDOW_MS,0,'models'));
 const db=new DatabaseSync(path.join(dir,'gateway-v2.sqlite'),{readOnly:true});
 try{
  assert.equal(db.prepare('SELECT count(*) AS n FROM rolling_attempt').get().n,1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM circuit').get().n,1);
 }finally{db.close()}
 assert.ok(fs.readdirSync(dir).every(file=>!fs.readFileSync(path.join(dir,file)).includes('不应落盘的上下文')));
});

test('异常估算与无效窗口不能静默绕过限制，时钟回退不释放已占用席位',t=>{
 const w=fresh(t);
 for(const n of [-1,0,1.2,Infinity,NaN,Number.MAX_SAFE_INTEGER+1]){
  assert.throws(()=>w.inspect('alpha',{requests:win(n)},now));
  assert.throws(()=>w.reserve('alpha',{tokens:win(5,n)},now,3,'responses'));
  if(n!==0)assert.throws(()=>w.reserve('alpha',one,now,n,'responses'));
 }
 assert.throws(()=>w.inspect('alpha',{tokens:win(2,MAX_WINDOW_MS+1)},now));
 assert.throws(()=>w.reserve('alpha',one,now,1,'untrusted text'));
 assert.throws(()=>w.reserve('alpha',one,-1,1,'models'));
 assert.throws(()=>w.reserve('alpha',null,now,1,'models'));
 accept(w.reserve('alpha',one,now+100,0,'models'));
 assert.deepEqual(w.reserve('alpha',one,now,1,'models'),result(['requests'],now+1100));
});

test('512 次混合请求与迟到回执逐步对照独立的时间线模型',t=>{
 const w=fresh(t),rows=[];
 let seed=0x72ad8,time=now;
 const draw=max=>{
  seed=(Math.imul(seed,1664525)+1013904223)>>>0;
  return Math.floor(seed/4294967296*max);
 };
 const policy={alpha:{requests:win(5,41),tokens:win(65,73)},beta:{requests:win(7,91),tokens:win(55,39)}};
 const check=(provider,estimate,at)=>{
  const p=policy[provider],site=rows.filter(row=>row.provider===provider);
  const requests=site.filter(row=>row.at+p.requests.windowMs>at);
  const tokens=site.filter(row=>row.at+p.tokens.windowMs>at);
  const used=tokens.reduce((n,row)=>n+(row.actual??row.estimate??0),0);
  const reasons=[];
  if(requests.length>=p.requests.limit)reasons.push('requests');
  if(used>=p.tokens.limit||used+(estimate??0)>p.tokens.limit)reasons.push('tokens');
  return {reasons,requests:requests.length,tokens:used};
 };
 const gate=(provider,estimate)=>{
  const p=policy[provider];
  if(estimate!=null&&estimate>p.tokens.limit)return result(['estimate'],null);
  const {reasons}=check(provider,estimate,time);
  if(!reasons.length)return null;
  for(let at=time+1;at<=time+Math.max(p.requests.windowMs,p.tokens.windowMs);at++)
   if(!check(provider,estimate,at).reasons.length)return result(reasons,at);
  assert.fail('timeline failed to find an expiry');
 };
 for(let i=0;i<512;i++){
  time+=draw(7);
  if(i%35===0)w.close();
  if(rows.length&&draw(2)){
   const row=rows[Math.max(0,rows.length-1-draw(18))];
   const actual=draw(5)?draw(85):null;
   const change=row.actual===undefined&&(!row.settled||actual!==null);
   assert.equal(w.settle(row.ticket,actual,time),change);
   if(change){
    row.settled=true;
    if(actual!==null)row.actual=actual;
   }
  }
  const provider=draw(2)?'alpha':'beta',p=policy[provider];
  const estimate=draw(8)?draw(28):null;
  const expected=gate(provider,estimate);
  const attempt=w.reserve(provider,p,time,estimate,'responses');
  if(expected)assert.deepEqual(attempt,expected);
  else rows.push({provider,at:time,estimate,ticket:accept(attempt)});
  const view=w.inspect(provider,p,time),model=check(provider,0,time);
  assert.deepEqual({reasons:view.reasons,requests:view.requests,tokens:view.tokens},model);
  assert.equal(view.nextAt,gate(provider,0)?.nextAt??null);
  assert.equal(view.tokens,view.reported+view.estimated);
 }
});
