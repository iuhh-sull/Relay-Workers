import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from '../qa/fixture.mjs';

test('detectStuck 识别重复失败与 A-B 乒乓，对合法轮询/新进展/用户插话零误报，且支持大工程 2 亿 Token 与非缓存统计',async t=>{
 const f=await fixture(`
  export {detectStuck} from './src/providers/stuck-detector.ts';
  export {repeatedFailure} from './src/providers/tool-feedback.ts';
  export {usageDetails} from './src/interfaces/usage.ts';
  export {executionPhase} from './src/runtime/execution-phase.ts';
  export {continuity} from './src/config/runtime.ts';
 `);
 t.after(f.close);
 const {detectStuck,repeatedFailure,jobInput,usageDetails,executionPhase,continuity}=f.api;

 const pair=(id,name,args,output)=>[
  {type:'function_call',call_id:id,name,arguments:JSON.stringify(args)},
  {type:'function_call_output',call_id:id,output}
 ];

 // 1. CLI non-zero exit repeats: nudge at 4, pause at 6
 const cliErr='Process exited with code 2\nError: missing target at 2026-12-24T12:00:01Z';
 const three=Array.from({length:3},(_,i)=>pair('c'+i,'exec_command',{cmd:'make'},cliErr)).flat();
 assert.equal(detectStuck(three),undefined);
 const four=[...three,...pair('c3','exec_command',{cmd:'make'},cliErr.replace('01Z','09Z'))];
 const nudge=detectStuck(four);
 assert.equal(nudge?.level,'nudge');
 assert.equal(nudge?.pattern,'repeat_error');
 assert.equal(nudge?.count,4);
 const six=[...four,...pair('c4','exec_command',{cmd:'make'},cliErr),...pair('c5','exec_command',{cmd:'make'},cliErr)];
 const pause=detectStuck(six);
 assert.equal(pause?.level,'pause');
 assert.equal(pause?.pattern,'repeat_error');
 assert.equal(pause?.count,6);

 // 2. A-B ping-pong error alternation: nudge at 6, pause at 8
 const errA=JSON.stringify({ok:false,error:{code:'ENOENT',message:'missing a'}});
 const errB='Exit code: 1\nSyntaxError: bad token';
 const ab6=[
  ...pair('a1','apply_patch',{file:'a.ts'},errA),...pair('b1','exec_command',{cmd:'pytest'},errB),
  ...pair('a2','apply_patch',{file:'a.ts'},errA),...pair('b2','exec_command',{cmd:'pytest'},errB),
  ...pair('a3','apply_patch',{file:'a.ts'},errA),...pair('b3','exec_command',{cmd:'pytest'},errB)
 ];
 const ppNudge=detectStuck(ab6);
 assert.equal(ppNudge?.level,'nudge');
 assert.equal(ppNudge?.pattern,'ping_pong');
 const ab8=[...ab6,...pair('a4','apply_patch',{file:'a.ts'},errA),...pair('b4','exec_command',{cmd:'pytest'},errB)];
 const ppPause=detectStuck(ab8);
 assert.equal(ppPause?.level,'pause');
 assert.equal(ppPause?.pattern,'ping_pong');

 // 3. Zero false positives: user turn, successful tool, polling tool, changing args, or disabled
 assert.equal(detectStuck([...six,{role:'user',content:'换条路试一下'}]),undefined);
 assert.equal(detectStuck([...six,...pair('ok1','apply_patch',{file:'a.ts'},JSON.stringify({ok:true}))]),undefined);
 const polling=Array.from({length:6},(_,i)=>pair('w'+i,'worker_wait',{job_id:'1'},JSON.stringify({ok:false,code:'timeout'}))).flat();
 assert.equal(detectStuck(polling),undefined);
 const diffArgs=Array.from({length:6},(_,i)=>pair('r'+i,'read_file',{path:`src/f${i}.ts`},errA)).flat();
 assert.equal(detectStuck(diffArgs),undefined);
 assert.equal(detectStuck(six,{enabled:false}),undefined);
 assert.equal(detectStuck(four,{threshold:6}),undefined);

 // 4. Existing repeatedFailure contract unchanged
 const json3=Array.from({length:3},(_,i)=>pair('j'+i,'box.run',{argv:['x']},errA)).flat();
 assert.match(repeatedFailure(json3),/三次/);

 // 5. continuity schema accepts stuck_detection and stuck_threshold
 const c=continuity.parse({stuck_detection:false,stuck_threshold:8});
 assert.deepEqual(c,{stuck_detection:false,stuck_threshold:8});

 // 6. 200M token budget accepted (up to 1B), non_cached and cache_hit_ratio accurate
 const parsed=jobInput.parse({
  task:'大工程持续开发',classification:'public',approved_providers:['demo'],provider:'demo',
  token_budget:200000000,token_reservation:150000000
 });
 assert.equal(parsed.token_budget,200000000);
 assert.equal(parsed.token_reservation,150000000);

 const row=f.make();
 row.job.token_budget=200000000;
 row.meter.input=180000000;
 row.meter.output=5000000;
 row.meter.cached=162000000;
 row.meter.used=185000000;
 const details=usageDetails(row,Date.now());
 assert.equal(details.tokens.total,185000000);
 assert.equal(details.tokens.cached,162000000);
 assert.equal(details.tokens.non_cached,23000000);
 assert.equal(details.tokens.cache_hit_ratio,0.9);
 assert.equal(details.tokens.remaining_budget,15000000);
 const phase=executionPhase(row);
 assert.equal(phase.total_tokens,185000000);
 assert.equal(phase.non_cached_tokens,23000000);
 assert.equal(phase.cache_hit_ratio,0.9);
});
