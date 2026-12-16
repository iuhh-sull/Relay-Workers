// One foreground run. RELAY_TEST_PLUGIN may point at an isolated build.
// node test/qa/workbench-soak.mjs --seconds 150 --interval 5
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fork} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {parseArgs} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {browserAPI,until,plugin} from '../demo/helpers.mjs';

const {values}=parseArgs({options:{
 seconds:{type:'string',default:'150'},interval:{type:'string',default:'5'}
}});
const seconds=Number(values.seconds),interval=Number(values.interval);
assert.ok(Number.isInteger(seconds)&&seconds>=15&&seconds<=43200,'--seconds 15..43200');
assert.ok(Number.isInteger(interval)&&interval>=4&&interval<=Math.min(120,seconds/2),'--interval 4..120 且不超过总时长一半');
const sha=b=>createHash('sha256').update(b).digest('hex');
const utc=()=>new Date().toISOString();
const run=utc().replace(/[:.]/g,'-');
const out=path.resolve('development/acceptance','workbench-'+run+'.jsonl');
fs.mkdirSync(path.dirname(out),{recursive:true});
fs.writeFileSync(out,'',{flag:'wx',mode:0o600});
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'relay-workbench-'));
const root=path.join(tmp,'plugin');
const env={PATH:process.env.PATH,HOME:tmp,TMPDIR:tmp,USERPROFILE:tmp,LOCALAPPDATA:tmp};
Object.assign(process.env,env);
const startTime=performance.now();
let started,worker,browser,cdp,page,post,rounds=0,messages=0,firstProblem;
const samples=[];
function record(phase,data={}){
 const line={phase,utc:utc(),elapsedMs:Math.round(performance.now()-startTime),rounds,...data};
 fs.appendFileSync(out,JSON.stringify(line)+'\n');
 if(phase!=='sample'||rounds%10===0)console.log(JSON.stringify(line));
}

// Runs only in the new demo process. Observe HTTP lifecycle without retaining
// request bodies or sockets. Simulate a dropped stream on explicit IPC only.
async function installProbe(){
 const {subscribe}=await import('node:diagnostics_channel');
 const streams=new Set();
 let server,opened=0,closed=0,requests=0,finished=0;
 subscribe('http.server.request.start',({request,response,server:listener})=>{
  server=listener;
  requests++;
  if(request.url.endsWith('/updates')){opened++;streams.add(response)}
  response.once('close',()=>{finished++;if(streams.delete(response))closed++});
 });
 process.on('message',op=>{
  if(op==='drop'){
   const active=streams.size;
   if(active===1)streams.values().next().value.destroy();
   process.send({active,dropped:active===1});
   return;
  }
  const before=process.memoryUsage();
  if(op==='sample')global.gc();
  const after=process.memoryUsage();
  const resources={};
  for(const key of process.getActiveResourcesInfo())resources[key]=(resources[key]??0)+1;
  server.getConnections((err,connections)=>process.send({
   before,after,resources,connections:err?null:connections,requests,finished,
   opened,closed,active:streams.size
  }));
 });
 process.on('disconnect',()=>process.exit(1));
 process.channel.unref();
}
async function probe(op='sample'){
 const pending=once(worker,'message',{signal:AbortSignal.timeout(5000)});
 worker.send(op);
 return (await pending)[0];
}
async function start(){
 // Pin the entire plugin so replacement of dist cannot change a running test.
 fs.cpSync(plugin,root,{recursive:true});
 const manifest=fs.readFileSync(path.join(root,'SHA256SUMS'),'utf8');
 const files=new Map();
 for(const line of manifest.trimEnd().split('\n')){
  const [,digest,name]=/^([a-f0-9]{64})  (.+)$/.exec(line)??[];
  assert.ok(name&&!path.isAbsolute(name)&&!name.split(/[\\/]/).includes('..'));
  const file=path.join(root,name);
  assert.ok(fs.lstatSync(file).isFile());
  assert.equal(sha(fs.readFileSync(file)),digest,name);
  files.set(name,digest);
 }
 for(const name of ['demo.mjs','panel/app.js','panel/index.html'])assert.ok(files.has(name));
 const hook=path.join(tmp,'probe.mjs');
 fs.writeFileSync(hook,'await ('+installProbe.toString()+')()');
 worker=fork(path.join(root,'demo.mjs'),['desk'],{
  cwd:tmp,env,execArgv:['--expose-gc','--import',hook],stdio:['ignore','ignore','inherit','ipc']
 });
 const marker=path.join(tmp,'CodexWorkersV2-Demo','desk.json');
 const info=await until(()=>{
  assert.equal(worker.exitCode,null,'工作台提前退出');
  return fs.existsSync(marker)&&JSON.parse(fs.readFileSync(marker,'utf8'));
 });
 assert.equal(info.pid,worker.pid);
 const base='http://127.0.0.1:'+info.port+'/w/'+info.instance+'/';
 ({post}=await browserAPI(base));
 assert.equal((await post('list')).demo,true);
 const packages=path.resolve('development/tools/browser/node_modules');
 const {default:binary}=await import(path.join(packages,'@sparticuz/chromium/build/esm/index.js'));
 const {chromium}=await import(path.join(packages,'playwright-core/index.mjs'));
 const args=binary.args.filter(x=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content)/.test(x));
 args.push('--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1');
 browser=await chromium.launch({executablePath:await binary.executablePath(),headless:true,args,env});
 const context=await browser.newContext({locale:'zh-CN',timezoneId:'UTC',viewport:{width:1400,height:920},serviceWorkers:'block'});
 context.setDefaultTimeout(8000);
 await context.route('**/*',route=>{
  if(route.request().url().startsWith(base))return route.continue();
  firstProblem??='已拦截非演练请求';
  return route.abort();
 });
 page=await context.newPage();
 page.on('pageerror',()=>{firstProblem??='工作台脚本异常'});
 page.on('response',r=>{if(r.status()>=400)firstProblem??='界面请求失败 '+r.status()});
 cdp=await context.newCDPSession(page);
 cdp.on('Network.eventSourceMessageReceived',()=>messages++);
 await cdp.send('Network.enable',{maxTotalBufferSize:1,maxResourceBufferSize:1});
 record('start',{file:out,seconds,interval,node:process.version,chromium:browser.version(),pid:worker.pid,
  protocol:info.protocol,manifest:sha(manifest),demo:files.get('demo.mjs'),panel:files.get('panel/app.js'),
  harness:sha(fs.readFileSync(import.meta.filename)),memoryUnit:'bytes',seedTasks:65});
 // Fill the first page before taking a baseline and keep one document alive.
 for(let i=0;i<65;i++){
  const {id}=await post('new',{provider:'xingchi',task:'历史演练 '+i,access:'text'});
  await post('cancel',{id});
 }
 await page.goto(base);
 await see('#connection','实时');
 await see('#demoFlag','本地演练');
 return marker;
}
const see=(selector,hasText)=>page.locator(selector).filter({hasText}).first().waitFor();
async function exercise(){
 const {id}=await post('new',{provider:'xingchi',task:'统计 3 5 7',access:'write',operation_id:randomUUID()});
 await page.locator('#jobs [data-arg="'+id+'"]').first().click();
 await see('#identity','待确认');
 const detail=()=>post('detail',{id});
 const initial=await detail();
 const since=after_event=>post('action',{action:'local_notifications',job_id:id,after_event});
 assert.equal((await probe('drop')).dropped,true);
 await see('#connection',/重连|定时/);
 await post('confirm',{id,revision:initial.revision,expected_version:initial.event});
 await see('#connection','实时');
 await see('#identity','已答复');
 await see('#content','合计 15');
 const first=await detail();
 const replay=await since(initial.event);
 assert.equal(replay.last_event,first.event);
 assert.ok(replay.events.some(e=>e.notifications.some(n=>n.kind==='answer.ready')));
 replay.events.forEach((e,i)=>assert.equal(e.event,initial.event+1+i));
 const screen=await post('screen',{id,after:0});
 const prior=messages;
 await page.locator('#take').click();
 await see('#owner','已接管');
 const term=page.locator('#xterm textarea');
 await term.pressSequentially('23 45');
 await term.press('Enter');
 const second=await until(async()=>{
  const d=await detail();
  return d.status==='answered'&&d.reply===2&&d;
 });
 const next=await post('screen',{id,after:screen.n});
 assert.ok(next.live&&!next.gap&&next.n>screen.n);
 assert.match(Buffer.concat(next.items.map(x=>Buffer.from(x.data,'base64'))).toString(),/合计 68/);
 await page.locator('#terminalTake').click();
 await see('#owner','只读');
 await page.locator('#tabs [data-arg=chat]').click();
 await see('#content','合计 68');
 const item=second.files.find(x=>x.file==='summary.md');
 const saved=await post('artifact',{id,reply:2,file:item.file,sha256:item.sha256});
 assert.equal(sha(saved),item.sha256);
 assert.match(saved.toString(),/合计 68/);
 await until(async()=>(await since(first.event)).events.some(e=>e.notifications.some(n=>n.kind==='control.released')));
 await post('close',{id});
 await see('#identity','已完成');
 const final=await until(async()=>{const d=await detail();return !d.live&&d});
 assert.ok(final.reply===2&&final.status==='completed'&&!final.queue.length);
 assert.ok(messages>prior,'重连后未观察到 SSE 消息');
 const tail=await since(first.event);
 assert.equal(tail.last_event,final.event);
 const notices=tail.events.flatMap(e=>e.notifications.map(n=>n.kind));
 for(const kind of ['control.acquired','control.released','answer.ready','resource.released'])
  assert.equal(notices.filter(n=>n===kind).length,1,kind);
 assert.equal(firstProblem,undefined);
 return {frames:next.items.length,events:final.event,downloadBytes:saved.length};
}
async function measure(phase,work){
 const loaded=Number((await page.locator('#loaded').innerText()).match(/(\d+)\s*$/)?.[1]);
 assert.equal(loaded,60,'自动刷新累积了尚未翻页的任务');
 const before=await cdp.send('Runtime.getHeapUsage');
 await cdp.send('HeapProfiler.collectGarbage');
 const after=await cdp.send('Runtime.getHeapUsage');
 const dom=await cdp.send('Memory.getDOMCounters');
 // A regular 30-second UI refresh may overlap a sample. Allow it to finish
 // before counting leftover requests, then require only one live SSE stream.
 const desk=await until(async()=>{
  const d=await probe();
  return d.requests-d.finished===d.active&&d;
 },3000);
 assert.equal(desk.active,1,'单页应保持一条事件流');
 assert.equal(desk.opened-desk.closed,1);
 assert.equal(desk.requests-desk.finished,desk.active,'存在未结束的普通请求');
 const row={ms:Math.round(performance.now()-started),rss:desk.after.rss,heap:desk.after.heapUsed,
  external:desk.after.external,uiHeap:after.usedSize,uiNative:after.embedderHeapUsedSize,
  nodes:dom.nodes,listeners:dom.jsEventListeners,documents:dom.documents,connections:desk.connections};
 samples.push(row);
 record(phase,{measuredMs:row.ms,work,messages,desk,ui:{before,after,dom,loaded}});
}
function trends(){
 const names=Object.keys(samples[0]).filter(k=>k!=='ms');
 const late=samples.slice(Math.floor(samples.length/2));
 function perHour(rows,k){
  const mean=rows.reduce((s,r)=>s+r.ms,0)/rows.length;
  const numerator=rows.reduce((s,r)=>s+(r.ms-mean)*r[k],0);
  const denominator=rows.reduce((s,r)=>s+(r.ms-mean)**2,0);
  return Math.round(3600000*numerator/denominator);
 }
 return Object.fromEntries(names.map(k=>{
  const start=samples[0][k],end=samples.at(-1)[k];
  return [k,{start,end,delta:end-start,peak:Math.max(...samples.map(r=>r[k])),
   perHour:perHour(samples,k),lateDelta:end-late[0][k],latePerHour:perHour(late,k)}];
 }));
}
let stopped=false;
function stop(){
 stopped=true;
 if(worker?.exitCode===null)worker.kill();
 void browser?.close().catch(()=>{});
}
process.once('SIGINT',stop);
process.once('SIGTERM',stop);
const watchdog=setTimeout(stop,(seconds+120)*1000);
try{
 const marker=await start();
 const warm=await exercise();
 await delay(700);
 started=performance.now();
 await measure('baseline',warm);
 const end=started+seconds*1000;
 while(!stopped&&performance.now()<end){
  const next=Math.min(end,performance.now()+interval*1000);
  const work=await exercise();
  rounds++;
  await delay(Math.max(300,next-performance.now()));
  await measure('sample',work);
 }
 assert.ok(!stopped&&rounds>=2&&performance.now()>=end,'运行时长不足或被中止');
 await browser.close();
 browser=undefined;
 // Let the HTTP client keep-alive expire before auditing the remaining sockets.
 const drained=await until(async()=>{
  const d=await probe('connections');
  if(d.active||d.connections||d.requests!==d.finished){await delay(350);return}
  return d;
 },12000);
 assert.equal(drained.opened,drained.closed);
 assert.ok(drained.opened>=rounds+2);
 const exit=once(worker,'exit',{signal:AbortSignal.timeout(10000)});
 await post('shutdown');
 const [code,signal]=await exit;
 assert.equal(code,0);
 assert.equal(signal,null);
 assert.ok(!fs.existsSync(marker));
 const maxGapMs=Math.max(...samples.slice(1).map((s,i)=>s.ms-samples[i].ms));
 record('complete',{measuredMs:samples.at(-1).ms,maxGapMs,messages,drained,trend:trends(),exitCode:code});
 console.log('sha256',sha(fs.readFileSync(out)),out);
}catch(error){
 record('incomplete',{reason:stopped?'中止或超时':error.message.slice(0,240)});
 throw error;
}finally{
 clearTimeout(watchdog);
 if(browser)await browser.close().catch(()=>{});
 if(worker?.exitCode===null&&worker.signalCode===null){
  const exited=once(worker,'exit',{signal:AbortSignal.timeout(4000)});
  worker.kill();
  await exited.catch(()=>worker.kill('SIGKILL'));
 }
 fs.rmSync(tmp,{recursive:true,force:true});
}
