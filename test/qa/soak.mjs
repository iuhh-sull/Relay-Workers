import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fixture,reports} from './fixture.mjs';

const smoke=process.argv[2]==='--smoke';
const runId=process.argv[smoke?3:2];
assert.ok(!runId||/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/.test(runId));
assert.ok(process.argv.length<=(smoke?4:3));
const period=smoke?150:120000;
const duration=smoke?1800:8*3600000;
const env=await fixture();
const {api}=env;
const started=new Date().toISOString();
const file=path.join(reports,smoke?(runId?'smoke-'+runId+'.jsonl':'smoke.jsonl'):
  'soak-'+(runId??started.replace(/[:.]/g,'-'))+'.jsonl');
const startedAt=performance.now();
const elapsed=()=>Math.floor(performance.now()-startedAt);
let cycles=0,wakes=0,frames=0,peak=0,initialHeap;
function log(phase,extra={}){
  const {rss,heapUsed}=process.memoryUsage();
  peak=Math.max(rss,peak);
  initialHeap??=heapUsed;
  const line={phase,utc:new Date().toISOString(),ms:elapsed(),cycles,wakes,frames,rss,heapUsed,
    heapDelta:heapUsed-initialHeap,peak,...extra};
  fs.appendFileSync(file,JSON.stringify(line)+'\n');
  if(phase!=='sample'||cycles%30===0)console.log(JSON.stringify(line));
}
try{
  fs.writeFileSync(file,'',{flag:smoke&&!runId?'w':'wx'});
  log('start',{smoke,duration,period,sha256:env.sha256,modules:env.modules,file,
    pid:process.pid,tty:!!(process.stdin.isTTY||process.stdout.isTTY||process.stderr.isTTY),
    targetUtc:new Date(startedAt+performance.timeOrigin+duration).toISOString()});
  const jobs=Array.from({length:6},(_,i)=>{
    const r=env.make('持续运行 '+i);
    r.status='answered';r.result={answer:'答复 '+i};
    api.persist(r);
    return r.id;
  });
  const screen=new api.ScreenBuffer(65536,128);
  const filter=new api.TerminalFilter();
  const lease=new api.ControlLease();
  let prev=0;
  for(;;){
    const i=cycles%jobs.length,id=jobs[i],r=api.read(id);
    const owner='connection-'+cycles;
    const {generation}=lease.control({owner,op:'acquire'});
    lease.assert(owner,generation);
    assert.throws(()=>lease.control({owner:'conflict',op:'acquire'}),/接管/);
    // Each local terminal client disconnects, then resumes at the last acknowledged frame.
    for(let f=0;f<160;f++)screen.write(filter.push(Buffer.from('终端行 '+cycles+' / '+f+'\r\n')));
    const data=screen.since(prev);
    assert.ok(data.gap);
    assert.equal(data.items.length,128);
    assert.equal(data.n,prev+160);
    prev=data.n;
    const last=Buffer.from(data.items.at(-1).data,'base64').toString();
    assert.equal(last,'终端行 '+cycles+' / 159\r\n');
    api.saveTerminalSnapshot(id,{generation:1,seq:prev,data:last});
    lease.control({owner,generation,op:'release'});
    assert.throws(()=>lease.assert(owner,generation),/失效/);
    assert.ok(!lease.controlled());
    if(cycles>=jobs.length){
      // Six real two-minute intervals exceed the product's ten-minute idle threshold.
      const now=smoke?Date.parse(r.updated)+601000:Date.now();
      const cp=api.sleepJob(id,r.event,now);
      assert.equal(api.readCheckpoint(id,cp.id).record.status,'sleeping');
      const message='继续 '+cycles;
      const mid=api.enqueue(id,message,owner);
      assert.equal(api.enqueue(id,message,owner),mid);
      assert.equal(api.read(id).status,'answered');
      assert.deepEqual(api.messages(id),[{id:mid,message}]);
      assert.equal(api.eventsSince(id,cp.event)[0].woke,true);
      api.removeMessage(id,mid);
      wakes++;
    }
    if(cycles%15===0)api.closeStorage();
    assert.equal(api.readTerminalSnapshot(id).data,last);
    assert.equal(api.read(id).result.answer,'答复 '+i);
    assert.equal(api.snapshot(r).get('input.txt').toString(),'持续运行 '+i);
    assert.deepEqual(api.messages(id),[]);
    frames+=160;cycles++;
    log('sample');
    if(elapsed()>=duration)break;
    await delay(Math.min(period,duration-elapsed()));
  }
  assert.ok(wakes>=(smoke?1:100)&&cycles>=(smoke?7:100));
  assert.equal(api.store().db.prepare('PRAGMA quick_check').get().quick_check,'ok');
  log('pass',{quickCheck:'ok'});
}catch(error){
  log('fail',{error:String(error)});throw error;
}finally{env.close()}
