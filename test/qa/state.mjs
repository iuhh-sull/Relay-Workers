import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {call,result} from './drivers.mjs';

export function tools({api,int,tag,digest},n){
  const guard=new api.ExecutionGuard();
  const batch=Array.from({length:int(2,8)},(_,i)=>call(tag+i));
  const selected=int(0,batch.length-1);
  const id=batch[selected].call_id;
  const returns=batch.map(x=>result(x.call_id,'结果 '+x.call_id));
  const item={tool:['read_file','write_file','run'][int(0,2)],execution_id:digest.slice(0,32)};
  const kind=n%8;
  assert.throws(()=>guard.commit([...batch,batch[selected]]),/重复/);
  assert.deepEqual(guard.ids,[]);
  guard.commit(batch);
  assert.equal(guard.uncertain,true);
  assert.throws(()=>guard.commit([{...batch[selected],arguments:'{}'}]),/重复/);
  guard.event({...item,state:'started'});
  if(kind===0)guard.event({...item,state:'started'});
  if(kind!==1)guard.event({...item,state:'finished',uncertain:kind===2});
  if(kind===3)returns[selected].output='timed out awaiting tool';
  if(kind===4)returns[selected].output=null;
  if(kind<=4){
    assert.throws(()=>guard.reconcile(returns),/不明/);
    assert.ok(guard.uncertain);
  }else{
    if(kind===5){
      assert.throws(()=>guard.reconcile(returns.filter(x=>x.call_id!==id)),/不明/);
      assert.deepEqual(guard.ids,[id]);
      assert.deepEqual(guard.reconcile(returns),[returns[selected]]);
    }else assert.deepEqual(guard.reconcile(returns),returns);
    assert.deepEqual(guard.reconcile(returns),[]);
    assert.equal(guard.uncertain,false);
    if(kind===6)assert.throws(()=>guard.reconcile([result(id,'changed')]),/不明/);
    if(kind===7)assert.throws(()=>guard.commit(batch),/重复/);
  }
  return ['duplicate-start','lost-exit','uncertain','timeout','null','partial','result-change','replay'][kind];
}

export function race({api,make,tag,int},n){
  const r=make(tag),id=r.id,other=api.read(id);
  const k=n%6;
  if(k===0){
    r.status='running';r.revision+=int(1,5);api.persist(r);
    other.status='running';other.revision++;
    assert.throws(()=>api.persist(other),/冲突|过期/);
    assert.equal(api.factsSince(id,0,'approval').length,1);
  }else if(k===1){
    r.generation=int(2,30);api.persist(r);
    const late=api.read(id);late.generation--;
    assert.throws(()=>api.persist(late),/过期/);
    assert.equal(api.read(id).generation,r.generation);
  }else if(k===2){
    r.status='cancelled';api.persist(r);
    const late=api.read(id);late.status='answered';late.result={answer:tag};
    assert.throws(()=>api.persist(late),/取消/);
    assert.equal(api.read(id).status,'cancelled');
  }else if(k===3){
    const mid=api.enqueue(id,tag,tag,r.event);
    assert.equal(api.enqueue(id,tag,tag,r.event),mid);
    assert.throws(()=>api.enqueue(id,tag+'2',tag),/不一致/);
    assert.throws(()=>api.editMessage(id,mid,tag+'3',r.event),/冲突/);
    assert.equal(api.messages(id)[0].message,tag);
  }else if(k===4){
    r.status='running';api.persist(r);
    const receipt=api.request(id,'pause',tag,r.event);
    assert.deepEqual(api.request(id,'pause',tag,r.event),receipt);
    assert.throws(()=>api.request(id,'resume',tag+'2',r.event),/冲突/);
    assert.ok(api.capabilities(r).resume);
    api.request(id,'resume',tag+'3',receipt.version);
    assert.ok(!api.capabilities(r).resume);
  }else{
    const generation=int(3,100),seq=int(1,200);
    api.saveTerminalSnapshot(id,{generation,seq,data:tag});
    assert.throws(()=>api.saveTerminalSnapshot(id,{generation:generation-1,seq:seq+1,data:'late'}),/过期/);
    assert.throws(()=>api.saveTerminalSnapshot(id,{generation,seq,data:'dup'}),/过期/);
    assert.equal(api.readTerminalSnapshot(id).data,tag);
  }
  const events=api.eventsSince(id,0);
  assert.deepEqual(events.map(e=>e.event),Array.from({length:api.read(id).event},(_,i)=>i+1));
  return ['approval','generation','cancel','queue-cas','pause','screen'][k];
}

export function crash(c,n){
  const {api,make,tag,int}=c;
  const k=n%6;
  const r=make(tag),id=r.id;
  const message='修改 '+tag;
  const mid=api.enqueue(id,message);
  const cp=api.checkpointJob(id);
  const db=api.store().db;
  if(k===0){
    const row=db.prepare('SELECT body FROM checkpoints WHERE job=? AND id=?').get(id,cp.id);
    const sql=db.prepare('UPDATE checkpoints SET body=? WHERE job=? AND id=?');
    const pos=int(1,row.body.length-5);
    const modified=row.body.slice(0,pos)+(row.body[pos]==='A'?'B':'A')+row.body.slice(pos+1);
    sql.run(modified,id,cp.id);
    assert.throws(()=>api.readCheckpoint(id),/认证失败|校验失败/);
    sql.run(row.body,id,cp.id);
  }else if(k===1){
    const p=path.join(api.dir(id),'snapshot.json');
    const material=fs.readFileSync(p);
    fs.writeFileSync(p,material.subarray(0,int(1,material.length-1)));
    assert.throws(()=>api.snapshot(r),SyntaxError);
    fs.writeFileSync(p,material);
  }else if(k===2){
    assert.throws(()=>api.transaction(({db})=>{
      db.prepare('DELETE FROM messages WHERE job=?').run(id);
      throw Error('模拟突然中止');
    }),/突然中止/);
  }else if(k===3){
    // SQLite's connection-local page limit exercises a real SQLITE_FULL without filling disk.
    const pages=db.prepare('PRAGMA page_count').get().page_count;
    db.exec('PRAGMA max_page_count='+pages);
    try{
      assert.throws(()=>api.transaction(({db})=>{
        db.prepare('DELETE FROM messages WHERE job=?').run(id);
        db.prepare("INSERT INTO meta VALUES (?,zeroblob(2097152))").run(tag);
      }),e=>e.errcode===13);
    }finally{db.exec('PRAGMA max_page_count=4294967294')}
  }else if(k===4){
    // Only our fixture's projection is removed. The encrypted task must still be authoritative.
    fs.unlinkSync(path.join(api.dir(id),'task.json'));
  }else{
    api.removeMessage(id,mid);
    assert.equal(api.messages(id).length,0);
  }
  api.closeStorage();
  const saved=api.readCheckpoint(id,cp.id);
  assert.equal(saved.sha256,cp.sha256);
  assert.deepEqual(saved.queue,[{id:mid,message}]);
  assert.equal(saved.record.job.task,tag);
  assert.equal(api.snapshot(api.read(id)).get('input.txt').toString(),tag);
  assert.deepEqual(api.messages(id),k===5?[]:saved.queue);
  return ['checkpoint-tamper','snapshot-truncated','rollback','sqlite-full','mirror-lost','reopen-after-remove'][k];
}

export function abruptExit(c){
  const {api,make,url,tmp}=c;
  const r=make('突然退出'),id=r.id;
  r.status='running';api.persist(r);api.enqueue(id,'待确认');
  api.closeStorage();
  const proc=spawnSync(process.execPath,['--input-type=module','-e',`
    import * as api from '${url}';
    const id='${id}';
    const r=api.read(id);r.pid=process.pid;api.persist(r);
    api.lease(id);api.claimMessage(id,0);
    const db=api.store().db;
    db.exec('BEGIN IMMEDIATE');
    db.prepare('DELETE FROM messages WHERE job=?').run(id);
    process.exit(73);`],{cwd:tmp,env:{LOCALAPPDATA:tmp,HOME:tmp,USERPROFILE:tmp},timeout:10000});
  assert.equal(proc.status,73,proc.stderr.toString());
  assert.deepEqual(api.recoverOrphans(),{tasks:1,leases:1,deliveries:1});
  assert.equal(api.read(id).status,'interrupted');
  assert.equal(api.messages(id)[0].delivery_state,'uncertain');
  assert.equal(api.claimMessage(id,0),undefined);
  assert.equal(api.readCheckpoint(id).reason,'orphaned');
  assert.equal(api.factsSince(id,0,'recovery').at(-1).data.replayed,false);
}

export function messages({api,make,tag,int,clock},n){
  const r=make(tag),id=r.id;
  const k=n%5;
  r.status='answered';r.result={answer:tag};r.generation=int(1,40);api.persist(r);
  const now=Date.parse(r.updated)+int(600001,999999);
  if(k===0){
    const ttl=int(150,450),lease=new api.ControlLease(clock.now,ttl,100);
    const {generation}=lease.control({owner:tag,op:'acquire'});
    clock.advance(ttl);
    assert.throws(()=>lease.assert(tag,generation),/失效/);
    assert.throws(()=>lease.control({op:'acquire',owner:'next'}),/接管/);
    clock.advance(101);
    const current=lease.control({op:'acquire',owner:'next'});
    assert.notEqual(current.generation,generation);
    assert.throws(()=>lease.assert(tag,generation),/失效/);
  }else if(k===1){
    api.enqueue(id,tag);
    assert.throws(()=>api.sleepJob(id,r.event,now),/冲突/);
    assert.throws(()=>api.sleepJob(id,api.read(id).event,now),/休眠/);
  }else{
    api.sleepJob(id,r.event,now);
    const mid=api.enqueue(id,tag,tag);
    assert.equal(api.enqueue(id,tag,tag),mid);
    assert.equal(api.read(id).status,'answered');
    assert.throws(()=>api.claimMessage(id,r.generation-1),/过期/);
    const delivery=api.claimMessage(id,r.generation);
    assert.equal(api.claimMessage(id,r.generation),undefined);
    if(k===2){
      api.settleMessage(id,delivery.delivery_id,'uncertain');api.closeStorage();
      assert.equal(api.claimMessage(id,r.generation),undefined);
      assert.throws(()=>api.removeMessage(id,mid),/核对/);
    }
    if(k===3)assert.throws(()=>api.editMessage(id,mid,tag+' edit'),/核对/);
    const receipt=api.settleMessage(id,delivery.delivery_id,'accepted');
    assert.equal(api.settleMessage(id,delivery.delivery_id,'accepted'),receipt);
    if(k===4)assert.throws(()=>api.settleMessage(id,delivery.delivery_id,'rejected'),/冲突/);
    assert.deepEqual(api.messages(id),[]);
    assert.deepEqual(api.factsSince(id,0,'message').map(x=>x.data.text),[tag]);
  }
  return ['lease-expiry','sleep-race','uncertain','edit-during-send','conflict-receipt'][k];
}
