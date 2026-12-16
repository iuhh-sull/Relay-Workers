import assert from 'node:assert/strict';
import test from 'node:test';
import {load} from './drivers.mjs';
import {sha} from './fixture.mjs';
import {sampleTasks} from './quality-tasks.mjs';
import {aggregate,continuous,markdown,matrix} from './quality.mjs';

// Generated traces keep these checks independent of concurrent QA runs.
const origin={bundle:sha('synthetic'),utc:'2026-01-01T00:00:00.000Z',node:'v24.0.0'};
function modelTrace(){
  const summary={...origin,seed:'relay-v2:20261215',passed:2000,failed:0,complete:true,cases:{},coverage:{}};
  const labels={
    sse:'eof json utf8 interrupt failed error tool-half done-only duplicate-call duplicate-done'.split(' '),
    http:'catalog-503 concurrent-503 503-billing stop stop 503-site 429-rate 429-concurrency stop stop stop stop stop 503-upstream 503-capacity 504-site'.split(' ')
  };
  const rows=[];
  for(const [name,total] of Object.entries({http:250,sse:250,tools:200,race:200,crash:150,compression:150,
    privacy:100,config:100,messages:100,handoff:300,continuity:200})){
    summary.cases[name]={required:total,passed:total};
    const counts=summary.coverage[name]={};
    for(let i=0;i<total;i++){
      const key=name+'-'+i;
      let variant=labels[name]?.[i%labels[name].length]??'excluded';
      if(name==='http'&&/^\d/.test(variant))variant+='-retry-after';
      counts[variant]=(counts[variant]??0)+1;
      const virtualMs=variant==='stop'||variant.startsWith('duplicate')?999999:i+1;
      rows.push({key,variant,ok:true,virtualMs,seed:sha(summary.seed+':'+key).slice(0,8)});
    }
  }
  const read=()=>{
    const trace=rows.map(x=>JSON.stringify(x)).join('\n')+'\n';
    return matrix(JSON.stringify({...summary,traceSha256:sha(trace)}),trace,origin.bundle);
  };
  return {summary,rows,read};
}

test('恢复率仅含预期重试成功的子集，分位数取最近秩',()=>{
  const {sse,http,sameBundle}=modelTrace().read();
  assert.deepEqual(sse,{samples:200,recovered:200,p50:124,p95:236,max:248});
  assert.deepEqual([http.samples,http.recovered,http.max,sameBundle],[109,109,248,true]);
});
test('未完成、指纹错误、重复编号、失败、分组错位的矩阵不能产生报告',()=>{
  const {rows,summary,read}=modelTrace();
  assert.throws(()=>matrix(JSON.stringify(summary),'truncated'),/矩阵与明细/);
  summary.complete=false;
  assert.throws(read,/未完成/);
  summary.complete=true;
  for(const mutation of [{key:'http-0'},{ok:false},{seed:'00000000'},{variant:'503-group-retry-after'},{virtualMs:-1}]){
    const before=rows[2];
    rows[2]={...before,...mutation};
    assert.throws(read);
    rows[2]=before;
  }
});

test('连续任务要求完整版本、周期、成功结论、真实计数及最终文件摘要一致',()=>{
  const c={...origin,seed:'relay-v2:1000:20261215',pass:true,interactions:1000,retries:[],cycles:[],boundaries:[],
    takeovers:[37,74,111,148,185],reloads:[47,94,141,188],
    meter:{turns:411,attempts:431,retries:20,tools:400,compactions:8,handoffs:3,input:8400,output:3200,used:11600},
    artifact:{verified:true,code:0,sha256:sha('200'),digest:sha('a'),patch_sha256:sha('b'),manifest_sha256:sha('c'),
      result_sha256:sha('d'),tests_sha256:sha('e')}};
  for(let i=1;i<=200;i++){
    if([1,23,46,69,92,115,138,161,184,199].includes(i)){
      for(const phase of ['before-tools','after-tools'])c.retries.push({cycle:i,phase,status:503});
    }
    const generation=Math.floor(i/54);
    if(i%18===0)c.boundaries.push({cycle:i,position:i*5,status:i%54?'compacted':'handoff',checkpoint:sha('checkpoint'),handoff:{generation}});
    c.cycles.push([i,5*i,2*i+c.retries.length+c.boundaries.length,2*i,generation,sha(String(i))]);
  }
  const read=fields=>continuous(JSON.stringify({...c,...fields}),'changed');
  const result=read();
  assert.deepEqual([result.failedAttempts,result.responseAttempts,result.sameBundle],[20,420,false]);
  for(const fields of [{pass:false},{retries:c.retries.slice(2)},{meter:{...c.meter,tools:399}},
    {artifact:{...c.artifact,verified:false}},{artifact:{...c.artifact,sha256:sha('wrong')}}])assert.throws(()=>read(fields));
});

test('固定任务能识别四类首稿缺陷，核对修正回执及压缩后事实，未测项保持未知',async()=>{
  const env=await load(true,true);
  try{
    const tasks=await sampleTasks(env);
    const totals=aggregate(tasks);
    assert.deepEqual(totals,{samples:8,firstPass:4,finalPass:8,detected:4,injected:4,rework:4,facts:24,retained:24});
    const doc=markdown({controls:{...origin,tasks,totals},matrix:modelTrace().read(),
      continuous:{...origin,sameBundle:false,failedAttempts:20,responseAttempts:420}});
    assert.match(doc,/含历史结果/);
    assert.match(doc,/金额未知/);
    assert.match(doc,/20 \/ 420（4.76%）/);
    assert.match(doc,/真实模型回答质量.*未知/);
  }finally{env.close()}
});
