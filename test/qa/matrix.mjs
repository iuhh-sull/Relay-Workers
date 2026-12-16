import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {reports,sha} from './fixture.mjs';
import {load,options} from './drivers.mjs';
import {http,sse} from './transport.mjs';
import {tools,race,crash,messages,abruptExit} from './state.mjs';
import {privacy,config} from './policy.mjs';
import {compression,handoff,continuity} from './contexts.mjs';

const seed='relay-v2:20261215';
const quotas=new Map([[http,250],[sse,250],[tools,200],[race,200],[crash,150],[compression,150],
  [privacy,100],[config,100],[messages,100],[handoff,300],[continuity,200]]);
const replay=process.argv[2];
const originalNow=Date.now;
const start=performance.now();
const env=await load();
const rows=[],summary={seed,utc:new Date().toISOString(),node:process.version,bundle:env.sha256,
  cases:{},coverage:{},passed:0,failed:0,complete:false};
const file=path.join(reports,'matrix.jsonl');
const save=()=>{
  if(replay)return;
  const body=rows.map(x=>JSON.stringify(x)+'\n').join('');
  fs.writeFileSync(file,body);
  summary.elapsedMs=Math.round(performance.now()-start);
  summary.traceSha256=sha(body);
  fs.writeFileSync(path.join(reports,'matrix.json'),JSON.stringify(summary,null,2)+'\n');
};
try{
  if(!replay){
    save();
    abruptExit(env);
    summary.abruptExit=true;
  }
  for(const [fn,required] of quotas){
    let passed=0;
    for(let i=0;i<required;i++){
      const key=fn.name+'-'+i;
      if(replay&&key!==replay)continue;
      const c=options(env,seed+':'+key);
      const row={key,seed:c.digest.slice(0,8),at:c.clock.now()};
      Date.now=c.clock.now;
      try{
        const label=await fn(c,i);
        assert.ok(label);
        row.variant=label;row.ok=true;
        const counts=summary.coverage[fn.name]??={};
        counts[label]=(counts[label]??0)+1;
        passed++;summary.passed++;
      }catch(error){
        row.ok=false;row.error=String(error).slice(0,300);summary.failed++;
        if(summary.failed<=3)console.error(key,error);
      }finally{Date.now=originalNow}
      row.virtualMs=c.clock.now()-row.at;
      rows.push(row);
    }
    if(!replay){
      summary.cases[fn.name]={required,passed};
      save();console.log(fn.name,passed,'/',required);
    }
  }
  assert.equal(rows.length,replay?1:2000);
  assert.equal(summary.failed,0);
  assert.equal(new Set(rows.map(row=>row.seed)).size,rows.length);
  assert.equal(env.api.store().db.prepare('PRAGMA quick_check').get().quick_check,'ok');
  if(!replay){
    for(const {required,passed} of Object.values(summary.cases))assert.equal(passed,required);
    summary.complete=true;
  }else console.log(rows[0]);
}finally{Date.now=originalNow;save();env.close()}
