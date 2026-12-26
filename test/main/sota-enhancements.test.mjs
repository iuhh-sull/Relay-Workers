import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {build} from 'esbuild';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {testTemp} from '../temp.mjs';
import {fixture} from '../qa/fixture.mjs';
import {parseDoctorCli} from '../../src/interfaces/cli.ts';

test('MCP 12/40 工具均声明标准 Tool Annotations，且只读/写/破坏性提示准确',async t=>{
 const root=testTemp('mcp-ann-'),server=path.join(root,'server.mjs');
 const env={HOME:root,USERPROFILE:root,APPDATA:root,LOCALAPPDATA:root,PATH:process.env.PATH};
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 await build({entryPoints:['src/main.ts'],outfile:server,format:'esm',target:'node24',platform:'node',packages:'external',bundle:true});
 fs.copyFileSync('test/fixtures/profiles.json',path.join(root,'profiles.json'));

 for(const full of [false,true]){
  const client=new Client({name:'ann-check',version:'1'});
  try{
   await client.connect(new StdioClientTransport({command:process.execPath,args:[server],cwd:root,stderr:'ignore',
    env:{...env,RELAY_MCP_PROFILE:full?'full':''}}));
   const {tools}=await client.listTools();
   assert.equal(tools.length,full?40:12);
   for(const tool of tools){
    assert.ok(tool.annotations,tool.name+' missing annotations');
    for(const flag of ['readOnlyHint','destructiveHint','idempotentHint','openWorldHint']){
     assert.equal(typeof tool.annotations[flag],'boolean',tool.name+'.'+flag);
    }
   }
   const byName=Object.fromEntries(tools.map(x=>[x.name,x.annotations]));
   if(!full){
    assert.equal(byName.worker_discover.readOnlyHint,true);
    assert.equal(byName.worker_wait.readOnlyHint,true);
    assert.equal(byName.worker_panel.readOnlyHint,true);
    assert.equal(byName.worker_collect.destructiveHint,true);
    assert.equal(byName.worker_control.destructiveHint,true);
    assert.equal(byName.worker_run.readOnlyHint,false);
    assert.equal(byName.worker_run.openWorldHint,true);
    const {resources}=await client.listResources();
    assert.deepEqual(resources,[]);
    const {resourceTemplates}=await client.listResourceTemplates();
    assert.deepEqual(resourceTemplates.map(r=>r.uriTemplate).sort(),
     ['relay://job/{job_id}/patch','relay://job/{job_id}/result']);
    await assert.rejects(()=>client.readResource({uri:'relay://job/not-a-uuid/result'}));
   }else{
    assert.equal(byName.worker_list.readOnlyHint,true);
    assert.equal(byName.worker_status.readOnlyHint,true);
    assert.equal(byName.worker_usage.readOnlyHint,true);
    assert.equal(byName.worker_cancel.destructiveHint,true);
   }
  }finally{await client.close()}
 }
});

test('repeat_noop 检测、香农熵高危赋值检测、untrusted_worker_output 标注与 doctor 诊断',async t=>{
 const f=await fixture(`
  export {detectStuck} from './src/providers/stuck-detector.ts';
  export {hasCredential,copyFinding,reviewRanges} from './src/privacy.ts';
  export {agentFeedback} from './src/interfaces/feedback.ts';
  export {doctorReport} from './src/application/doctor.ts';
 `);
 t.after(f.close);
 const {detectStuck,hasCredential,copyFinding,reviewRanges,agentFeedback,doctorReport}=f.api;

 // 1. repeat_noop: 5 identical read_file outputs -> nudge, 7 -> pause; write clears immediately
 const pair=(id,name,args,output)=>[
  {type:'function_call',call_id:id,name,arguments:JSON.stringify(args)},
  {type:'function_call_output',call_id:id,output}
 ];
 const sameRead=Array.from({length:5},(_,i)=>pair('r'+i,'read_file',{path:'a.ts'},'line1\nline2')).flat();
 const noopNudge=detectStuck(sameRead);
 assert.equal(noopNudge?.level,'nudge');
 assert.equal(noopNudge?.pattern,'repeat_noop');
 assert.equal(noopNudge?.count,5);
 const sevenRead=[...sameRead,...pair('r5','read_file',{path:'a.ts'},'line1\nline2'),...pair('r6','read_file',{path:'a.ts'},'line1\nline2')];
 const noopPause=detectStuck(sevenRead);
 assert.equal(noopPause?.level,'pause');
 assert.equal(noopPause?.pattern,'repeat_noop');
 assert.equal(detectStuck([...sevenRead,...pair('w1','apply_patch',{file:'a.ts'},'ok')]),undefined);
 const variedRead=Array.from({length:7},(_,i)=>pair('v'+i,'read_file',{path:'a.ts',offset:i*100},'line'+i)).flat();
 assert.equal(detectStuck(variedRead),undefined);

 // 1b. repeat_monologue: 4 identical assistant texts without tools/user -> nudge, 6 -> pause; user or tool clears
 const monoLine='I am still thinking about the same issue and will keep waiting here.';
 const mono4=Array.from({length:4},()=>({role:'assistant',content:[{type:'output_text',text:monoLine}]}));
 const monoNudge=detectStuck(mono4);
 assert.equal(monoNudge?.level,'nudge');
 assert.equal(monoNudge?.pattern,'repeat_monologue');
 assert.equal(monoNudge?.count,4);
 const mono6=[...mono4,{role:'assistant',content:monoLine},{role:'assistant',content:monoLine}];
 const monoPause=detectStuck(mono6);
 assert.equal(monoPause?.level,'pause');
 assert.equal(monoPause?.pattern,'repeat_monologue');
 assert.equal(detectStuck([...mono6,{role:'user',content:'continue'},{role:'assistant',content:monoLine}]),undefined);
 assert.equal(detectStuck([...mono6,...pair('t1','read_file',{path:'a.ts'},'ok')]),undefined);

 // 2. Controlled Shannon entropy secret detection + zero false positives on UUID/SHA-256/placeholder/Blender
 const highEnt='webhook_key = "k9Q7xM2pL8vR4wN1zB6cF3hJ5tY0dG9a"';
 assert.equal(hasCredential(highEnt),true);
 assert.equal(copyFinding(highEnt)?.kind,'凭据格式');
 assert.ok(reviewRanges(highEnt,'app.ts').length>0);
 // Safe literals must NOT trigger
 for(const safe of [
  'signing_key = "550e8400-e29b-41d4-a716-446655440000"',
  'client_token = "0b12ffb2a8b29e3e9b9f92f222690fbe92c566d1c122854932ccfd8d62dc2e8f"',
  'webhook_key = "example-placeholder-value-1234567890"',
  'webhook_key = process.env.WEBHOOK_KEY',
  'const signing_key = process.env.MY_SIGNING_KEY_2026;',
  'world_pos = obj.matrix_world@v.co.xyz'
 ]){
  assert.equal(copyFinding(safe,false,'app.py'),undefined,'unexpected hit: '+safe);
 }
 // reviewRanges must return an array even when hitting limit and merge overlaps
 const limited=reviewRanges('webhook_key = "k9Q7xM2pL8vR4wN1zB6cF3hJ5tY0dG9a"\nclient_secret = "k9Q7xM2pL8vR4wN1zB6cF3hJ5tY0dG9a"','app.ts',1);
 assert.ok(Array.isArray(limited)&&limited.length===1);
 // read_file containing "Exit code: 1" must NOT trigger repeat_error; appended logs >240 chars must NOT trigger repeat_noop
 const readErrLog=Array.from({length:6},(_,i)=>pair('re'+i,'read_file',{path:'ci.log'},'header\nExit code: 1\nline '+i)).flat();
 assert.equal(detectStuck(readErrLog),undefined);
 const longPrefix='x'.repeat(300);
 const growingLog=Array.from({length:7},(_,i)=>pair('gl'+i,'read_file',{path:'run.log'},longPrefix+' tail-'+i)).flat();
 assert.equal(detectStuck(growingLog),undefined);

 // 3. External worker output carries content_trust='untrusted_worker_output'
 const waitOut=agentFeedback('worker_wait',{job_id:'j1',ready:true,reply:1,answer_preview:'hello world'},{});
 assert.equal(waitOut.content_trust,'untrusted_worker_output');
 assert.equal(waitOut.answer_preview,'hello world');
 const resOut=agentFeedback('worker_result',{job_id:'j1',reply:1,result:{answer:'worker says hi'}},{});
 assert.equal(resOut.content_trust,'untrusted_worker_output');
 assert.equal(resOut.result.answer,'worker says hi');
 const colOut=agentFeedback('worker_collect',{answer:'summary',reply:1,items:[],offset:0,has_more:false},{});
 assert.equal(colOut.content_trust,'untrusted_worker_output');

 // 4. doctorReport & CLI arg parser
 const doc=await doctorReport({sandbox:false});
 assert.equal(doc.runtime.node_ok,true);
 assert.equal(doc.sandbox.skipped,true);
 assert.equal(typeof doc.storage.total_bytes,'number');
 assert.equal(typeof doc.clients.codex.present,'boolean');
 assert.equal(typeof doc.clients.antigravity.present,'boolean');
 assert.deepEqual(parseDoctorCli(['--no-sandbox']),{sandbox:false});
 assert.throws(()=>parseDoctorCli(['unexpected']));
});
