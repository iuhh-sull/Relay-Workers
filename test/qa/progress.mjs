import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {reports,sha} from './fixture.mjs';

const read=name=>fs.readFileSync(path.join(reports,name),'utf8');
const summary=JSON.parse(read('matrix.json'));
const trace=read('matrix.jsonl');
const rows=trace.trimEnd().split('\n').map(x=>JSON.parse(x));
assert.equal(summary.complete,true);
assert.equal(summary.traceSha256,sha(trace));
assert.equal(rows.length,2000);
assert.equal(new Set(rows.map(x=>x.key)).size,2000);
assert.ok(rows.every(x=>x.ok));
for(const [name,{required,passed}] of Object.entries(summary.cases)){
  assert.equal(required,passed);
  assert.equal(rows.filter(r=>r.key.startsWith(name+'-')).length,passed);
}
const task=JSON.parse(read('continuous.json'));
assert.equal(task.pass,true);
assert.equal(task.interactions,1000);
assert.equal(task.cycles.length,200);
assert.equal(task.boundaries.length,11);
assert.equal(task.artifact.sha256,task.cycles.at(-1).at(-1));
assert.equal(task.artifact.verified,true);
assert.equal(JSON.parse(read('resources.json')).pass,true);
const names=fs.readdirSync(reports).filter(n=>/^soak-[0-9TZ.-]+\.jsonl$/.test(n)).sort();
const name=names.at(-1);
assert.ok(name);
const samples=read(name).trimEnd().split('\n').map(x=>JSON.parse(x));
const [start]=samples,last=samples.at(-1);
assert.equal(start.phase,'start');
assert.equal(start.smoke,false);
assert.equal(start.duration,28800000);
const data=samples.slice(1,last.phase==='sample'?undefined:-1);
for(const [i,x] of data.entries()){
  assert.equal(x.phase,'sample');
  assert.equal(x.cycles,i+1);
  assert.equal(x.frames,x.cycles*160);
  assert.equal(x.wakes,Math.max(0,x.cycles-6));
  if(i>0)assert.ok(x.ms>data[i-1].ms);
}
const outcome={matrix:rows.length,interactions:task.interactions,resources:true,soak:name,
  phase:last.phase,ms:last.ms,cycles:last.cycles,wakes:last.wakes,frames:last.frames,peakRss:last.peak,
  heapDelta:last.heapDelta,observed:last.utc};
if(last.phase==='pass'){
  assert.equal(last.cycles,data.length);
  assert.equal(last.wakes,data.at(-1).wakes);
  assert.ok(last.ms>=start.duration&&last.cycles>=100&&last.wakes>=100);
  const median=values=>values.sort((a,b)=>a-b)[Math.floor(values.length/2)];
  for(const key of ['rss','heapUsed']){
    const diff=median(data.slice(-30).map(x=>x[key]))-median(data.slice(0,30).map(x=>x[key]));
    outcome[key+'MedianDeltaBytes']=diff;
  }
  outcome.sha256=sha(read(name));
}else process.exitCode=last.phase==='sample'||last.phase==='start'?2:1;
console.log(JSON.stringify(outcome,null,2));
