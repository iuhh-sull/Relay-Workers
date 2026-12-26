import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from '../qa/fixture.mjs';

test('worker_list 默认按 1B 精简投影：活跃优先、保留未关闭 failed、过滤 closed/cancelled 且支持全量回查',async t=>{
 const f=await fixture(`
  export {agentFeedback} from './src/interfaces/feedback.ts';
  export {catalog} from './src/config/catalog.ts';
  export {configAction,localConfigAction} from './src/config/index.ts';
 `);
 t.after(f.close);
 const {agentFeedback,catalog,configAction,localConfigAction}=f.api;
 const mk=(i,status,bundle='demo')=>({
  job_id:`job-${i}`,bundle,status,provider:'p1',model:'m1',event:i+1,reply:1,
  ready:status==='answered',updated:1000-i,execution_phase:{kind:'waiting'},awaiting_input:false,
  task:'超长任务描述'.repeat(80),summary:'长摘要'.repeat(80)
 });
 const raw={
  providers:[{
   id:'p1',destination:'https://api.example.com/v1',default_model:'m1',allowed_models:['m1'],paused:false,
   concurrency:{limit:2,active:0},provider_budget:{occupied:0,occupied_job_ids:[]},
   effective_continuity:{enabled:true,interactions:true,tokens:true,provider:true,threshold:90,token_ratio:0.8,
    provider_reserve:5,retry_mode:'limited',retries:true,retry_limit:5,idle:true,idle_minutes:10,
    periodic:true,checkpoint_every:15,prepare:true,remind:true,verify:true,fallback:true,native:'default'},
   rolling:{requests:0,tokens:0,reasons:[]},
   metrics:{attempts:0,errors:0,cooldown:0}
  }],
  jobs:[
   mk(1,'closed'),mk(2,'cancelled'),mk(3,'failed','alpha'),mk(4,'running','alpha'),
   mk(5,'answered','beta'),mk(6,'sleeping','beta'),mk(7,'failed','beta'),
   ...Array.from({length:12},(_,k)=>mk(8+k,'closed'))
  ]
 };
 const rawBytes=Buffer.byteLength(JSON.stringify(raw));
 const summary=agentFeedback('worker_list',raw,{});
 const summaryBytes=Buffer.byteLength(JSON.stringify(summary));
 assert.equal(summary.detail,'summary');
 assert.equal(summary.jobs_total,19);
 assert.equal(summary.jobs_omitted,14);
 assert.deepEqual(summary.jobs.map(j=>[j.job_id,j.status]),[
  ['job-4','running'],['job-5','answered'],['job-6','sleeping'],['job-3','failed'],['job-7','failed']
 ]);
 assert.equal(summary.jobs[0].task,undefined);
 assert.equal(summary.providers[0].effective_continuity,undefined);
 assert.deepEqual(summary.providers[0].continuity_summary,{enabled:true,retry_mode:'limited',retry_limit:5,idle_minutes:10});
 assert.equal(summary.providers[0].rolling,undefined);
 assert.equal(summary.providers[0].metrics,undefined);
 assert.ok(summaryBytes<rawBytes*0.4,`expected significant shrink: ${summaryBytes} vs ${rawBytes}`);

 const onlyAlpha=agentFeedback('worker_list',raw,{bundle:'alpha'});
 assert.deepEqual(onlyAlpha.jobs.map(j=>j.job_id),['job-4','job-3']);

 const withClosed=agentFeedback('worker_list',raw,{include_closed:true,jobs_limit:20});
 assert.equal(withClosed.jobs.length,19);
 assert.equal(withClosed.jobs_omitted,0);

 const full=agentFeedback('worker_list',raw,{detail:'full'});
 assert.equal(full.detail,'full');
 assert.equal(full.jobs.length,19);
 assert.ok(full.providers[0].effective_continuity);

 // Verify failed never crowds out active jobs when >10 total open jobs
 const crowded={...raw,jobs:[
  ...Array.from({length:10},(_,k)=>mk(k,'failed')),
  mk(10,'running'),mk(11,'sleeping')
 ]};
 const top10=agentFeedback('worker_list',crowded,{});
 assert.equal(top10.jobs.length,10);
 assert.deepEqual(top10.jobs.slice(0,2).map(j=>j.status),['running','sleeping']);

 // Capabilities: direct service call stays full (DEV-03 contract), MCP boundary defaults to summary
 const fullCap=catalog();
 const directFull=configAction({op:'catalog'});
 const mcpSummary=agentFeedback('assistant_capabilities',directFull,{});
 const localFull=localConfigAction({op:'catalog'});
 assert.equal(directFull.count,fullCap.count);
 assert.ok(directFull.items[0].description);
 assert.equal(mcpSummary.count,fullCap.count);
 assert.equal(localFull.count,fullCap.count);
 assert.equal(mcpSummary.detail,'summary');
 assert.equal(localFull.detail,undefined);
 assert.ok(Buffer.byteLength(JSON.stringify(mcpSummary))<Buffer.byteLength(JSON.stringify(localFull))*0.5);
 const queried=agentFeedback('assistant_capabilities',configAction({op:'catalog',query:'reasoning',limit:5}),{query:'reasoning',limit:5});
 assert.ok(queried.items.length>0&&queried.items.length<=5);
 assert.equal(queried.count,fullCap.count);
 assert.ok(queried.items.every(it=>it.name.includes('reasoning')||it.type));
});
