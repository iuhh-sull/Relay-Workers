import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {reports} from './fixture.mjs';
import {load,options,textItem,user} from './drivers.mjs';
import {server} from './contexts.mjs';

const env=await load(true,true);
const {api,tmp,make}=env;
const c=options(env,'relay-v2:resources');
const report={utc:new Date().toISOString(),bundle:env.sha256,pass:false};
try{
  const candidates=Array.from({length:2048},(_,i)=>({created:c.clock.now(),provider:'demo',priority:9,depends_on:[],
    id:String(i),tokens:40,bytes:50,group:'g'+(i%8)}));
  candidates.at(-1).priority=0;
  candidates.at(-1).created-=11*60000;
  const limits={slots:100,perGroup:20,byProvider:{demo:80},byGroup:new Map(),tokens:3200,bytes:4000,environmentReady:true};
  const selected=api.select(candidates,limits,c.clock.now());
  assert.equal(selected.length,80);
  assert.equal(selected[0].id,'2047');
  assert.equal(new Set(selected.map(x=>x.id)).size,80);
  const counts=Object.values(Object.groupBy(selected,x=>x.group)).map(group=>group.length);
  assert.deepEqual(counts,Array(8).fill(10));
  report.scheduler={candidates:candidates.length,ageBoost:selected[0].id,admitted:counts};

  const {items}=api.policy.configAction({op:'catalog'});
  assert.equal(new Set(items.map(x=>x.name)).size,106);
  assert.ok(items.every(x=>x.description&&x.channels.interactive&&x.evidence));
  report.catalog={count:items.length,active:items.filter(x=>x.available).map(x=>x.name)};

  const r=make('双窗口同时确认');
  const children=Array.from({length:2},()=>spawn(process.execPath,['--input-type=module','-e',`
    import * as api from '${env.url}';
    const r=api.read('${r.id}');
    process.stdin.once('data',()=>{
      try{r.status='running';r.revision++;api.persist(r,r.event)}
      catch(e){if(/冲突/.test(e.message))process.exitCode=42;else throw e}
      finally{api.closeStorage();process.stdin.destroy()}
    });
    console.log('ready');`],{cwd:tmp,env:{LOCALAPPDATA:tmp,HOME:tmp,USERPROFILE:tmp},timeout:10000}));
  const exited=Promise.all(children.map(child=>once(child,'exit')));
  await Promise.all(children.map(child=>once(child.stdout,'data')));
  children.forEach(child=>child.stdin.end('go'));
  const outcomes=(await exited).map(x=>x[0]).sort((a,b)=>a-b);
  assert.deepEqual(outcomes,[0,42]);
  assert.equal(api.factsSince(r.id,0,'approval').length,1);
  report.crossProcessApproval={exitCodes:outcomes,accepted:1};

  const collision=make('文件落盘失败');
  const dest=path.join(api.dir(collision.id),'files');
  fs.mkdirSync(dest);
  fs.writeFileSync(path.join(dest,'report.txt'),'已保存');
  assert.throws(()=>api.policy.save(collision.id,new Map(),new Map([['report.txt',Buffer.from('替代')]]),collision.job,[]),
    {code:'EEXIST'});
  assert.equal(fs.readFileSync(path.join(dest,'report.txt'),'utf8'),'已保存');
  assert.equal(fs.existsSync(path.join(api.dir(collision.id),'manifest.json')),false);
  report.fileCollision='preserved';

  const ready=api.read(r.id);
  api.recordInteractions(ready,[user('起点')],Array.from({length:89},(_,i)=>textItem('记录 '+i)));
  api.persist(ready);
  const service=server(c);
  const opts={server:service.rpc,threadId:'t',signal:new AbortController().signal,allowed:()=>true,verify:async()=>true};
  assert.equal(await api.compactJob(ready,opts),'compacted');
  assert.equal(api.shouldRollover(ready),false);
  const again=await api.compactJob(api.read(r.id),opts);
  report.afterCompaction={again,attempts:api.read(r.id).meter.attempts};
  assert.equal(again,'blocked','无进展时重复压缩');
  assert.equal(report.afterCompaction.attempts,1);
  service.check();
  report.pass=true;
}finally{
  console.log(JSON.stringify(report));
  fs.writeFileSync(path.join(reports,'resources.json'),JSON.stringify(report,null,2)+'\n');
  env.close();
}
