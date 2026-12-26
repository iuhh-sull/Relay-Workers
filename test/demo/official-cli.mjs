import {execFileSync} from 'node:child_process';
import {testTemp} from '../temp.mjs'
import {ptyDriver} from '../fixtures/pty-driver.mjs';
// End to end with the actual pinned CLI, Linux PTY, bridge, relay, SQLite and
// result verifier. Only the WSL launcher and upstream HTTPS are replaced.
// Dedicated synthetic workspace, no account, remote service or host project.
import {build} from 'esbuild';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {plugin} from './helpers.mjs';

const cli=path.resolve('development/tools/cli-rehearsal/usr/local/bin/codex');
const modes=process.argv.slice(2);
const fileName='sample.md';
const prompt='统计测试数字 2 和 3';
const normalized=JSON.stringify;
export function eventFrames(output,model,web=false,input=12){
 const item=output;
 const msg=output.type==='message';
 const r={id:'resp_'+randomUUID(),model,object:'response',created_at:1,status:'completed',output:[item],
   usage:{input_tokens:input,output_tokens:5,total_tokens:input+5}};
 const events=[{type:'response.created',response:{...r,status:'in_progress',output:[]}},
   {type:'response.output_item.added',output_index:0,item:msg?{...item,status:'in_progress',content:[]}:{...item,status:'in_progress',input:''}},
   {type:msg?'response.output_text.delta':'response.custom_tool_call_input.delta',output_index:0,
    item_id:item.id,content_index:0,delta:msg?item.content[0].text:item.input},
   {type:'response.output_item.done',output_index:0,item},
   {type:'response.completed',response:r}];
 if(item.type==='function_call'){
  events[1].item={...item,status:'in_progress',arguments:''};
  events[2]={type:'response.function_call_arguments.delta',item_id:item.id,output_index:0,delta:item.arguments};
 }
 if(item.type==='mcp_call')events.splice(2,1);
 if(web){
  const item={type:'web_search_call',id:'ws_'+randomUUID(),status:'completed',action:{type:'search',query:'public sample'}};
  r.output.unshift(item);
  for(const ev of events)if('output_index' in ev)ev.output_index=1;
  events.splice(1,0,{type:'response.output_item.added',item:{...item,status:'in_progress'},output_index:0},
    {type:'response.output_item.done',item,output_index:0});
 }
 return new Response(events.map((ev,i)=>'event: '+ev.type+'\ndata: '+JSON.stringify({...ev,sequence_number:i})+'\n\n').join(''),
  {headers:{'content-type':'text/event-stream'}});
}
export const message=text=>({id:'msg_'+randomUUID(),role:'assistant',type:'message',status:'completed',content:[{type:'output_text',text,annotations:[]}]});
const tool={id:'ctc_'+randomUUID(),call_id:'call_'+randomUUID(),type:'custom_tool_call',status:'completed',namespace:'functions',name:'exec',
 input:'text(await tools.mcp__box__write_file({"path":"sample.md","text":"hello"}))'};
const modelingCode=`import json, statistics
from pathlib import Path
values = [int(x) for x in Path("sample.csv").read_text().split(",")]
model = {"mean": statistics.mean(values), "variance": statistics.pvariance(values)}
Path("model.json").write_text(json.dumps(model))
print("RESULT", model["mean"])
`;
export const syntheticCall=(name,args)=>({...tool,id:'ctc_'+randomUUID(),call_id:'call_'+randomUUID(),
 input:'text(await tools.mcp__box__'+name+'('+JSON.stringify(args)+'))'});
export function assertDeniedReceipt(request,callId,reason){
 const receipts=request.input.filter(x=>x.call_id===callId&&
  ['custom_tool_call_output','function_call_output'].includes(x.type));
 assert.equal(receipts.length,1,'原调用必须收到一次失败回执');
 // The CLI can wrap JSON in a code-mode text block and escape it again.
 const receipt=JSON.stringify(receipts[0].output).replace(/\\+"/g,'"');
 assert.match(receipt,/"code"\s*:\s*"operation_denied"/);
 assert.match(receipt,new RegExp('"reason"\\s*:\\s*"'+reason+'"'));
 assert.match(receipt,/"executed"\s*:\s*false/);
 assert.ok(!request.input.some(x=>x.role==='developer'&&JSON.stringify(x.content??'').includes('本机权限反馈 ')));
}
const modeling=[
 syntheticCall('write_file',{path:'model.py',text:modelingCode}),
 syntheticCall('run',{command:'python3 model.py',seconds:8}),
];
export async function load(t,mode,onRequest,loopback){
 assert.ok(fs.existsSync(cli),'需要独立的 0.177.4 Linux CLI 测试工具');
 const root=testTemp('official-');
 const work=path.join(root,'workspace'),tmp=path.join(root,'tmp'),bin=path.dirname(cli);
 for(const f of [work,tmp])fs.mkdirSync(f);
 for(const name of ['HOME','LOCALAPPDATA','USERPROFILE','CODEX_HOME','APPDATA'])process.env[name]=root;
 // Host profile and WSL project are distinct in deployment.
 process.env.USERPROFILE=path.join(root,'host-profile');
 fs.mkdirSync(process.env.USERPROFILE);
 process.env.TMPDIR=tmp;
 const env={HOME:tmp,TMPDIR:tmp,CODEX_HOME:tmp,LANG:'C.UTF-8',PATH:bin+':/usr/bin:/bin',
   NO_PROXY:'127.0.0.1,localhost',HTTPS_PROXY:'http://127.0.0.1:1',HTTP_PROXY:'http://127.0.0.1:1'};
 // This adapter emulates the image root. Use a real empty /home in
 // that root, independently of accounts in the Linux test runner.
 const homes=path.join(root,'image-home')
 fs.mkdirSync(homes)
 fs.writeFileSync(path.join(tmp,'relay-packages'),'');
 for(const file of ['client.py','bridge.py','command.py']){
  const code=fs.readFileSync(path.join(plugin,'sandbox',file),'utf8')
   .replaceAll("'/etc/relay-packages'",normalized(path.join(tmp,'relay-packages')))
   .replaceAll("'/home'",normalized(homes)).replaceAll("'/work'",normalized(work)).replaceAll("'/usr/local/bin/codex'",normalized(cli)).replaceAll("'/tmp/", "'"+tmp+"/")
   .replaceAll("dir='/tmp'","dir='"+tmp+"'");
  fs.writeFileSync(path.join(tmp,file),code);
 }
 fs.copyFileSync('test/fixtures/profiles.json',path.join(root,'profiles.json'));
 const out=path.join(root,'api.mjs');
 const requests=[],captured=[],deniedCalls=[];
 let pause;
 const simulate=async(url,init)=>{
  init.signal?.throwIfAborted();
  if(String(url).endsWith('/models'))return Response.json({object:'list',data:[{id:'gpt-6.3-astra',object:'model',context_window:200000}]});
  const body=JSON.parse(init.body);
  const title=body.text?.format?.schema?.properties?.title;
  const meta=JSON.parse(body.client_metadata['x-codex-turn-metadata']);
  captured.push([title?'title':'main',body.reasoning?.effort,meta.reasoning_effort]);
  if(title&&body.tools?.some(t=>t.type==='web_search'))throw Error('标题不应有搜索权限');
  if(meta.request_kind==='compaction'){
   captured.at(-1)[0]='compact-'+meta.compaction.trigger;
   return eventFrames(message('RELAY_NATIVE_SUMMARY'),body.model);
  }
  if(title)return eventFrames(message('{"title":"统计演练"}'),body.model);
  requests.push(body);
  if(onRequest)return onRequest(body,requests.length,work,String(url));
  if(mode.startsWith('cmd-')&&requests.length===1)
   return eventFrames(syntheticCall('run',{argv:['touch','fixed name'],seconds:8}),body.model);
  if((mode==='restrict'||mode==='inflight')&&requests.length===1)return eventFrames(tool,body.model);
  if(mode==='restrict'&&requests.length===2)return new Response(null,{status:503});
  if(mode==='inflight'&&requests.length===2){
   configureSite({paused:true});
   return eventFrames(syntheticCall('write_file',{path:fileName,text:'must-not-run'}),body.model);
  }
  if(mode==='outage'||mode==='manual'){
   if(requests.length===1)return eventFrames(tool,body.model);
   if(mode==='manual'&&requests.length===7)pause();
   if(requests.length<=4||mode==='manual'&&requests.length<=7)
    return Response.json({error:{code:'billing_service_error'}},{status:503,headers:{'retry-after':'3'}});
   if(mode==='outage'&&requests.length===5)
    return new Response('data: {"type":"response.output_text.delta","delta":"UNCOMMITTED_42"}\n\n');
  }
  if(mode==='denied'&&requests.length===1||mode==='twice'&&requests.length<=2){
   const call=mode==='twice'?syntheticCall('read_file',{filename:'sample.md'}):
    syntheticCall('write_file',{path:fileName,text:'hello'});
   deniedCalls.push(call.call_id);
   return eventFrames(call,body.model);
  }
  if(mode==='syntax'&&requests.length===1)return eventFrames({...tool,input:
   "// Inspect the approved sample\nconst row = await tools.mcp__box__read_file({ path: './sample.csv', }); text(row);"},body.model);
  if(mode==='read'&&requests.length===1)return eventFrames(syntheticCall('read_file',{path:'sample.csv'}),body.model);
  if(mode==='filtered'&&requests.length===1)return eventFrames(syntheticCall('run',{command:"printf '%s%s%s\\n' 'pass' 'word=' 'synthetic-private'",seconds:5}),body.model);
  if(mode==='filtered'&&requests.length===2)return eventFrames(syntheticCall('read_file',{path:'sample.csv'}),body.model);
  if(mode==='modeling'&&requests.length<=modeling.length)return eventFrames(modeling[requests.length-1],body.model);
  if(mode==='exec'&&requests.length===1)return eventFrames(tool,body.model);
  if(mode==='compact-post'&&requests.length===1)return eventFrames(message('SAMPLE_5'),body.model,false,1100);
  return eventFrames(message(requests.length===1?'SAMPLE_5':'SAMPLE_OK'),body.model,mode==='research'&&requests.length===1);
 };
 globalThis.simulation=simulate;
 const originalFetch=globalThis.fetch;
 globalThis.fetch=async(url,options)=>{
  if(loopback&&/^http:\/\/127\.0\.0\.1:\d+$/.test(loopback)&&new URL(url).origin===loopback)
   return originalFetch(url,options);
  throw Error('禁止联网');
 };
 t.after(()=>{globalThis.fetch=originalFetch});
 await build({stdin:{resolveDir:process.cwd(),contents:[
  "export * from './src/state.ts';export {attend} from './src/attend.ts';",
  "export {jobInput,reason,configAction,inputs,state} from './src/policy.ts';export {DeskSession} from './src/application/delivery.ts';",
  "export {requestStop,request} from './src/orchestration/control.ts';export {messageReceipt} from './src/sessions/queue.ts';",
  "export {usageDetails} from './src/interfaces/usage.ts';",
  "export {localAssistantCeiling} from './src/application/ceiling.ts';",
  "export {reviewCommand} from './src/application/command-review.ts';",
  "export {deskAction,describe} from './src/application/workbench.ts';",
  "export {submitDesk} from './src/application/submissions.ts';",
  "export {localSites} from './src/application/sites.ts';",
  "export {localWorkspace} from './src/application/workspaces.ts';",
  "export {localCollection} from './src/application/collection.ts';",
  "export {recentMerge} from './src/application/merge-undo.ts';",
  "export {workspaceSyncInfo,syncWorkspace,syncAuthorizedProject} from './src/runtime/workspace-sync.ts';",
  "export {setSandboxDriverForTest} from './src/sandbox/registry.ts';",
  "export {thawWork} from './src/runtime/progress.ts';"
 ].join('\n')},outfile:out,platform:'node',format:'esm',bundle:true,packages:'external',plugins:[
  {name:'synthetic-environment',setup(b){
   // Match test/run.mjs for targeted CLI tests that do not use its source copy.
   b.onLoad({filter:/\/src\/config\/legacy-sites\.ts$/},args=>{
    const source=fs.readFileSync(args.path,'utf8');
    const profiles=JSON.parse(fs.readFileSync(path.join(root,'profiles.json'),'utf8')).providers;
    const hosts=Object.entries(profiles).map(([name,{baseURL}])=>{
     const {hostname}=new URL(baseURL);
     assert.ok(hostname.endsWith('.example.org'));
     return [name,baseURL,hostname];
    });
    const configure='for(const [name,url,host] of '+JSON.stringify(hosts)+')if(prior[name])Object.assign(prior[name],{url:digest(url),host:digest(host)});';
    return {contents:source+'\n'+configure,loader:'ts'};
   });
   b.onLoad({filter:/\/src\/gateway\.ts$/},args=>{
    if(loopback)return;
    const source=fs.readFileSync(args.path,'utf8');
    const code=source.replace(/export async function connect\(id:string\)\{[^}]+\}/,
      "export async function connect(id:string){let offset=0;return clientFor(id,'offline-example',globalThis.simulation,"+
      "{...runtime,now:()=>Date.now()+offset,sleep:async(ms,signal)=>{signal.throwIfAborted();globalThis.beforeRetry?.();offset+=ms}})}");
    assert.notEqual(code,source);
    return {contents:code,loader:'ts'};
   });
  }}
 ]});
 const api=await import(pathToFileURL(out));
 api.setSandboxDriverForTest(ptyDriver({work,env}));
 const configureSite=policy=>api.localSites({op:'save',provider:'xingchi',policy,
  expected_hash:api.localSites({op:'list'}).hash,operation_id:randomUUID()});
 t.after(()=>{api.setSandboxDriverForTest(undefined);api.closeStorage();fs.rmSync(root,{recursive:true,force:true})});
 return {api,requests,captured,work,configureSite,deniedCalls,onPause(fn){pause=fn}};
}
if(import.meta.url===pathToFileURL(process.argv[1]).href)
for(const mode of modes.length?modes.filter(m=>m!=='workspace'):['default','exec','persistent','ultra','read','syntax','modeling','filtered','research','denied','twice','outage','manual','restrict','inflight']){
 test('官方 Linux CLI 0.177.4 + 实际 PTY + 模拟站点 · '+mode,{timeout:50000},async t=>{
  const {api,requests,captured,work,configureSite,deniedCalls,onPause}=await load(t,mode);
  const outage=mode==='outage'||mode==='manual';
  const revoke=mode==='restrict'||mode==='inflight';
  const command=mode.startsWith('cmd-');
  const exec=command||mode==='exec'||revoke||outage,denied=mode==='denied'||mode==='twice',copy=denied||['read','syntax','modeling','filtered'].includes(mode),search=mode==='research'||mode==='modeling'||mode==='filtered';
  const compact=mode.startsWith('compact-');
  const effort=exec||copy||search||compact||mode==='default'?undefined:mode;
  const assistant_id=copy?'Astra助手':'default';
  if(copy){
   api.configAction({op:'create',assistant_id,values:{model:'gpt-6.3-astra',model_reasoning_effort:'persistent'},
     expectedVersion:0,operationId:randomUUID()});
   const dir=path.join(api.state,'inbox','trial');
   fs.mkdirSync(dir,{recursive:true});
   fs.writeFileSync(path.join(dir,'sample.csv'),'31,37,43');
   fs.writeFileSync(path.join(dir,'unrelated.md'),'sample-only-EXCLUDED');
  }
  const job=api.jobInput.parse({provider:'xingchi',approved_providers:['xingchi'],role:'general',assistant_id,
    classification:copy?'approved-copy':'public',workspace:exec||copy?'isolated-copy':'text',
    tools:[...(command?['shell']:[]),...(exec||['read','syntax'].includes(mode)||denied?['filesystem']:copy?['filesystem','python']:[]),...(search?['research']:[])],
    network:search?'public-search':'disabled',file_access:['read','syntax'].includes(mode)||denied?'read':undefined,
    bundle:copy?'trial':undefined,selected_files:copy?[{file:'sample.csv'}]:undefined,timeout:outage?1800:35,
    max_turns:mode==='manual'?2:0,
    command_review:command||undefined,
    continuity:compact?{enabled:mode==='compact-relay',threshold:1,fallback:false,
     native_post_turn_percent:mode==='compact-post'?1:0}:undefined,
    cli:mode==='compact-post'?{model_context_window:64000}:undefined,
    model:copy?undefined:'gpt-6.3-astra',task:prompt,effort});
  const r=api.create(randomUUID(),job,'xingchi',api.inputs(job));
  if(command&&['cmd-allow','cmd-forbidden','cmd-error'].includes(mode)){
   r.context.commandRules=mode==='cmd-error'?'invalid=':'prefix_rule(pattern=["touch"],decision="'+mode.slice(4)+'") # local-only';
   api.persist(r);
  }
  const id=r.id,view=new api.DeskSession(id,r.revision);
  const setPolicy=(expectedVersion,policy)=>api.localAssistantCeiling({assistant_id,op:'save',expectedVersion,policy,operationId:randomUUID()});
  if(mode==='restrict'){
   globalThis.beforeRetry=()=>{
    setPolicy(0,{max_access:'read',public_search:false,allow_whole_bundle:false,providers:null});
    delete globalThis.beforeRetry;
   };
   t.after(()=>{delete globalThis.beforeRetry});
  }
  let ended=false;
  // Ordinary exhausted retries return to the prompt. Exercise the explicit
  // pause/resume path here to retain the current logical request.
  if(mode==='manual')onPause(()=>api.request(id,'pause',randomUUID(),api.read(id).event));
  const running=api.attend(id,view).finally(()=>{ended=true});
  const wait=async(reply)=>{
   for(let ticks=0;ticks<225;ticks++){
    const live=api.read(id);
    if(live.status==='answered'&&live.reply===reply)return live;
    if(ended||live.error&&!((mode==='manual'||revoke)&&live.context?.terminal?.retryable)){
     throw Error(JSON.stringify({status:live.status,error:live.error,activity:live.activity.slice(-4),captured}))
    }
    await delay(70);
   }
   throw Error('未在时限内收到 CLI 回执 '+JSON.stringify([captured,api.read(id).activity.slice(-4)]));
  };
  try{
   if(command){
    const written=()=>fs.existsSync(path.join(work,'fixed name'));
    if(mode==='cmd-yes'||mode==='cmd-no'){
     for(let i=0;i<110&&!api.read(id).context.approval&&!ended;i++)await delay(70);
     const asked=api.read(id),item=asked.context.approval;
     assert.ok(item,JSON.stringify([asked.error,asked.activity.slice(-5)]));
     assert.deepEqual(item.argv,['touch','fixed name']);
     assert.equal(written(),false);
     const q={job_id:id,expected_version:asked.event,operation_id:randomUUID(),digest:item.digest,execution_id:item.execution_id,allow:mode==='cmd-yes'};
     assert.throws(()=>api.reviewCommand({...q,execution_id:'0'.repeat(32)}));
     assert.deepEqual(api.reviewCommand(q),api.reviewCommand(q));
     assert.throws(()=>api.reviewCommand({...q,operation_id:randomUUID(),allow:!q.allow}));
    }
    const reply=await wait(1),ok=['cmd-yes','cmd-allow'].includes(mode);
    assert.equal(reply.result.answer,'SAMPLE_OK');
    assert.equal(written(),ok,JSON.stringify(reply.activity));
    assert.equal(requests.length,2);
    assert.equal(reply.context.approval,undefined);
    assert.ok(!JSON.stringify(requests).includes('local-only'));
    assert.equal(reply.result.evidence.filter(e=>e.tool==='run'&&e.state==='finished').length,ok?1:0);
    api.requestStop(id,'finish');await running;
    return
   }
   if(revoke){
    for(let i=0;i<100&&!api.read(id).context?.terminal?.retryable;i++)await delay(60);
    const suspended=api.read(id);
    assert.equal(suspended.status,'interrupted',suspended.error);
    const reason=mode==='inflight'?/本站已暂停/:/助手上限/;
    assert.match(suspended.error,reason);
    assert.equal(suspended.meter.turns,2);
    assert.equal(requests.length,2);
    assert.equal(api.thawWork(suspended,api.snapshot(suspended)).files.get(fileName).toString(),'hello');
    assert.throws(()=>api.request(id,'retry',randomUUID(),suspended.event));
    assert.throws(()=>view.keys(Buffer.from('no input\r')),reason);
    await delay(500);
    assert.equal(requests.length,2);
    assert.equal(fs.readFileSync(path.join(work,fileName),'utf8'),'hello');
    if(mode==='inflight')configureSite(null);
    else setPolicy(1,null);
    await delay(500);
    assert.equal(requests.length,2);
    api.request(id,'retry',randomUUID(),api.read(id).event);
   }
   if(mode==='manual'){
    for(let i=0;i<180&&!api.read(id).context?.terminal?.retryable;i++)await delay(60);
    const interrupted=api.read(id);
    assert.equal(interrupted.status,'interrupted',interrupted.error);
    assert.equal(interrupted.context.terminal.retryable,true,JSON.stringify({error:interrupted.error,requests:requests.length,turns:interrupted.meter.turns,activity:interrupted.activity.slice(-3)}));
    assert.equal(interrupted.meter.turns,2);
    assert.equal(requests.length,7);
    const {files,evidence}=api.thawWork(interrupted,api.snapshot(interrupted));
    assert.equal(files.get(fileName)?.toString(),'hello');
    assert.deepEqual(evidence.map(x=>[x.tool,x.state]),[['write_file','started'],['write_file','finished']]);
    assert.ok(!fs.readFileSync(path.join(api.dir(id),interrupted.context.workPoint.slot===1?'progress.next.enc':'progress.enc'),'utf8').includes('hello'));
    api.request(id,'resume',randomUUID(),interrupted.event);
    api.request(id,'retry',randomUUID(),api.read(id).event);
   }
   const first=await wait(1);
   if(compact){
    assert.equal(first.result.answer,'SAMPLE_5');
    if(mode==='compact-manual'){
     await delay(850);
     const call=()=>api.request(id,'compact',op,version),op=randomUUID(),version=api.read(id).event;
     assert.equal(call().requested,true);
     assert.deepEqual(call(),call());
    }
    for(let i=0;i<140&&api.read(id).context?.nativeCompact?.state!=='received';i++)await delay(70);
    const pending=api.read(id);
    assert.equal(pending.context?.nativeCompact?.state,'received',JSON.stringify([captured,pending.activity.slice(-4)]));
    assert.equal(pending.result.answer,'SAMPLE_5');assert.equal(pending.reply,1);
    assert.equal(pending.interactions,first.interactions);
    assert.equal(pending.meter.compactions??0,0);
    assert.equal(pending.meter.turns,2);
    assert.equal(pending.context.nativeCompact.trigger,mode==='compact-post'?'auto':'manual');
    assert.throws(()=>api.request(id,'compact',randomUUID(),pending.event));
    await delay(750);
    view.deliver({text:'统计 6 和 9',operation_id:randomUUID(),expected_version:api.read(id).event});
    const next=await wait(2);
    assert.equal(next.interactions,first.interactions+2);
    assert.equal(next.meter.compactions,1);
    assert.equal(next.meter.handoffs??0,0);
    assert.equal(next.result.answer,'SAMPLE_OK');
    assert.equal(next.context.window,2);
    assert.equal(next.context.latestUser,'统计 6 和 9');
    assert.ok(!JSON.stringify(next.context.requirements??[]).includes('RELAY_NATIVE_SUMMARY'));
    return
   }
   const measured=api.usageDetails(first);
   assert.ok(measured.local.first_response_ms>=0&&Number.isInteger(measured.local.first_response_ms));
   assert.ok(measured.local.first_event_ms>=measured.local.first_response_ms);
   assert.ok(measured.local.full_response_ms>=measured.local.first_event_ms);
   assert.ok(measured.local.measured_attempts>=requests.length+1);
   assert.equal(measured.local.attempts,measured.local.measured_attempts);
   assert.equal(measured.local.attempts,measured.local.logical_turns+
    (measured.local.auxiliary_turns??0)+(measured.local.retries??0)+1);
   assert.ok(measured.recent_attempts.some(x=>x.kind==='models'));
   assert.doesNotMatch(JSON.stringify(measured.recent_attempts),/UNCOMMITTED|sample|SAMPLE|Bearer|\.md/);
   if(exec){
    if(revoke){
     assert.equal(requests.length,3);
     assert.deepEqual(requests[2],requests[1]);
     assert.equal(first.meter.turns,2);
     assert.equal(first.meter.retries,1);
    }
    assert.equal(measured.local.timed_tools,1);
    assert.equal(measured.local.tool_duration_ms,first.result.evidence[1].duration_ms);
    assert.equal(fs.readFileSync(path.join(work,fileName),'utf8'),'hello');
    assert.equal(fs.readFileSync(path.join(first.result.folder,'files',fileName),'utf8'),'hello');
    assert.deepEqual(first.result.evidence.map(e=>[e.tool,e.state]),[['write_file','started'],['write_file','finished']]);
    assert.equal(first.meter.tools,1);
    assert.match(first.result.answer,/SAMPLE_OK/);
    if(outage){
     assert.ok(measured.local.retry_and_window_wait_ms>=9000);
     assert.equal(measured.recent_attempts.filter(x=>x.status===503).length,mode==='manual'?6:3);
     assert.equal(first.meter.turns,2);
     assert.equal(first.meter.retries,mode==='manual'?6:4);
     assert.equal(requests.length,mode==='manual'?8:6);
     assert.equal(new Set(requests.slice(1).map(normalized)).size,1);
     assert.doesNotMatch(normalized(first.result),/UNCOMMITTED_42/);
     assert.equal(first.partial_text,undefined);
     assert.equal(first.context.workPoint,undefined);
     if(mode==='manual'){
      api.requestStop(id,'finish');
      await running;
      assert.equal(api.read(id).status,'completed');
      return;
     }
    }
   }else if(copy){
    assert.equal(first.meter.native_persistent,true);
    assert.equal(first.model,'gpt-6.3-astra');
    assert.equal(first.job.effort,'persistent');
    assert.equal(fs.existsSync(path.join(work,'unrelated.md')),false);
    assert.doesNotMatch(JSON.stringify(requests),/unrelated\.md|sample-only-EXCLUDED/);
    assert.equal(fs.readFileSync(path.join(work,'sample.csv'),'utf8'),'31,37,43');
    if(denied){
     const count=mode==='twice'?2:1,reason=mode==='twice'?'format':'disabled';
     assert.equal(requests.length,count+1);
     assert.equal(new Set(deniedCalls).size,count);
     deniedCalls.forEach((callId,i)=>assertDeniedReceipt(requests[i+1],callId,reason));
     assert.ok(!first.context.awaitingInput);
     assert.equal(first.error,undefined);
     assert.equal(api.messages(id).length,0);
     assert.equal(first.meter.tools,0);
     assert.equal(fs.existsSync(path.join(work,'sample.md')),false);
     assert.equal(first.result.answer,'SAMPLE_OK');
     assert.deepEqual(first.result.artifacts,[]);
     const feedback=first.context.lastToolDenial;
     assert.equal(feedback.code,'operation_denied');
     assert.equal(feedback.reason,reason);
     assert.equal(feedback.executed,false);
     assert.equal(feedback.missing,mode==='twice'?'read_file':'write_file');
     assert.deepEqual(feedback.allowed,['text','list_files','read_file','view_image']);
     assert.doesNotMatch(JSON.stringify(feedback),/sample\.md/);
     assert.equal(api.factsSince(id,0,'approval').filter(v=>v.data?.code==='operation_denied').length,count);
    }else if(mode==='filtered'){
     assert.ok(requests[0].tools.some(t=>t.type==='web_search'));
     assert.equal(first.meter.tools,2);
     assert.equal(first.result.answer,'SAMPLE_OK');
     for(const body of requests.slice(1)){
      const outputs=body.input.filter(i=>i.type==='custom_tool_call_output');
      assert.match(JSON.stringify(outputs),/本机已遮蔽敏感内容/);
      assert.doesNotMatch(JSON.stringify(body),/password=synthetic-private/);
     }
     assert.match(JSON.stringify(requests[2].input),/31,37,43/);
     assert.deepEqual(first.result.evidence.map(x=>x.state),['started','finished','started','finished']);
     assert.doesNotMatch(JSON.stringify(first.result.evidence),/password=synthetic-private/);
    }else if(mode==='modeling'){
     assert.ok(requests[0].tools.some(t=>t.type==='web_search'));
     const folder=path.join(first.result.folder,'files');
     assert.deepEqual(JSON.parse(fs.readFileSync(path.join(folder,'model.json'))),{mean:37,variance:24});
     assert.equal(fs.readFileSync(path.join(folder,'model.py'),'utf8'),modelingCode);
     const done=first.result.evidence.find(e=>e.tool==='run'&&e.state==='finished');
     assert.equal(done.code,0);assert.match(done.stdout,/RESULT 37/);
     assert.match(JSON.stringify(requests.at(-1).input),/RESULT 37/);
     assert.equal(first.meter.tools,2);
    }else{
     assert.match(JSON.stringify(requests.at(-1).input),/31,37,43/);
     assert.deepEqual(first.result.artifacts,[]);
     assert.deepEqual(first.result.evidence.map(e=>e.tool),['read_file','read_file']);
    }
   }else {
    if(search){
     const body=requests[0];
     const tools=[...body.tools??[],...body.input.filter(v=>v.type==='additional_tools').flatMap(v=>v.tools)];
     console.log('检索声明',tools.map(t=>[t.type,t.name,t.tools?.map(x=>x.name)]));
     assert.equal(first.meter.tools,1);
     assert.ok(tools.some(t=>t.type==='web_search'||t.type==='web_search_preview'||t.name==='web'));
     assert.equal(fs.readdirSync(work).length,0);
    }
    assert.equal(first.result.answer,'SAMPLE_5');
   }
   if(mode==='persistent')assert.equal(first.meter.native_persistent,true);
   if(mode==='ultra')assert.equal(first.meter.native_ultra,true);
   await delay(700);
   const next={text:'统计 6 和 9',operation_id:randomUUID(),expected_version:api.read(id).event};
   const sent=view.deliver(next);
   const second=await wait(2);
   assert.equal(second.result.answer,'SAMPLE_OK');
   const receipt=api.messageReceipt(id,next.operation_id);
   assert.equal(receipt.message_id,sent.message_id);
   assert.equal(receipt.delivered,true);
   assert.equal(api.messages(id).length,0);
   assert.equal(requests.length,outage?7:revoke||['modeling','twice','filtered'].includes(mode)?4:exec||copy?3:2);
   assert.equal(second.meter.turns,outage||revoke?3:requests.length);
   console.log('本机回环，角色/请求值/CLI 元数据',captured);
   api.requestStop(id,'finish');
   await running;
   assert.equal(api.read(id).status,'completed');
  }finally{
   if(!ended)api.requestStop(id,'cancel');
   await running;
  }
 });
}

if(import.meta.url===pathToFileURL(process.argv[1]).href&&(!modes.length||modes.includes('workspace')))
 test('只写副本 · 文件工具、跨入口同步、缺失项和脱敏写回均在最终答复前验证',{timeout:50000},async t=>{
  const project=fs.mkdtempSync('/tmp/relay-file-tools-');
  t.after(()=>fs.rmSync(project,{recursive:true,force:true}));
  const at=name=>path.join(project,name);
  const read=name=>fs.readFileSync(at(name),'utf8');
  const original='const api_key = "demo-'+randomUUID()+'";\nexport const attempts = 1;\n';
  fs.writeFileSync(at('config.ts'),original);
  fs.writeFileSync(at('old.ts'),'from IDE');
  const observations=[],seen=[];
  const {api,requests,work}=await load(t,'workspace',(body,n)=>{
   const frame=item=>eventFrames(item,body.model);
   const file=name=>fs.existsSync(at(name))?read(name):null;
   const copy=name=>path.join(work,name);
   if(n===1)return frame(syntheticCall('write_file',{path:'added.ts',text:'first\n'}));
   if(n===2){
    observations.push(file('added.ts'));
    for(const request of [
     r=>api.syncWorkspace({job_id:r.id,revision:r.revision,operation_id:randomUUID()}),
     r=>api.syncAuthorizedProject(r,randomUUID(),r.event)
    ]){
     const result=request(api.read(id));
     seen.push([result.state,result.added,api.workspaceSyncInfo(api.read(id)).conflicts]);
    }
    fs.unlinkSync(at('old.ts'));
    fs.writeFileSync(at('ide.ts'),'from user');
    return frame(syntheticCall('edit_file',{path:'added.ts',old_text:'first',new_text:'second'}));
   }
   if(n===3){
    observations.push(file('added.ts'),fs.existsSync(copy('ide.ts'))&&fs.readFileSync(copy('ide.ts'),'utf8'));
    return frame(syntheticCall('apply_patch',{patch:'*** Begin Patch\n*** Update File: added.ts\n@@\n-second\n+third\n*** End Patch\n'}));
   }
   if(n===4){
    observations.push(file('added.ts'));
    const view=fs.readFileSync(copy('config.ts'),'utf8');
    if(!view.includes('[relay-protected-')||view.includes(original.split('"')[1]))throw Error('expected masked view');
    return frame(syntheticCall('write_file',{path:'config.ts',text:'// header\n'+view}));
   }
   observations.push(file('config.ts')==='// header\n'+original,file('old.ts'));
   return frame(message('FILES_OK'));
  });
  const site=api.localWorkspace({op:'list'}).sites.find(s=>s.provider==='xingchi');
  const bundle='write-tools';
  const request={op:'save',provider:site.provider,destination:site.destination,bundle,assistant_id:'default',
   folder:project,access:'write',mode:'auto',task:'Edit the example files',expected_version:0,operation_id:randomUUID()};
  const {proof,expires,items}=api.localWorkspace(request).copy_review;
  assert.equal(items[0].protectable,true);
  const {job_id:id}=api.localWorkspace({...request,copy_choice:{proof,expires,include:[],protect:[0]}});
  api.localCollection({op:'set',bundle,mode:'merge',workspace_version:1,after_command:true,expected_version:0,operation_id:randomUUID()});
  const view=new api.DeskSession(id,api.read(id).revision);
  const running=api.attend(id,view);
  try{
   for(let i=0;i<360;i++){
    const r=api.read(id);
    if(r.status==='answered'||r.error)break;
    await delay(70);
   }
   const result=api.read(id);
   assert.equal(result.result?.answer,'FILES_OK',JSON.stringify([result.status,result.error,result.activity.slice(-4)]));
   assert.deepEqual(result.result.evidence.filter(x=>x.state!=='started').map(x=>[x.tool,x.state]),
    ['write_file','edit_file','apply_patch','write_file'].map(name=>[name,'finished']));
   assert.deepEqual(seen,[['done',0,[]],['done',0,[]]]);
   assert.deepEqual(observations,['first\n','second\n','from user','third\n',true,null]);
   assert.equal(requests.length,5);
   assert.ok(!JSON.stringify(requests).includes(original.split('"')[1]));
   assert.equal(fs.existsSync(at('old.ts')),false);
   assert.ok(!fs.readFileSync(path.join(work,'config.ts'),'utf8').includes(original.split('"')[1]));
  }finally{
   api.requestStop(id,'finish');
   await running;
  }
 });

if(import.meta.url===pathToFileURL(process.argv[1]).href&&(!modes.length||modes.includes('workspace')))
 test('官方 CLI · 手动和主端同步只推进相同回执，保留未写回的改动、还原和删除',{timeout:50000},async t=>{
  const project=fs.mkdtempSync('/tmp/relay-sync-proof-');
  t.after(()=>fs.rmSync(project,{recursive:true,force:true}));
  const names=['edited.txt','reverted.txt','removed.txt','same.txt'];
  const put=(name,data)=>fs.writeFileSync(path.join(project,name),data);
  for(const name of names)put(name,'H0');
  const values=folder=>[...names,'helper.txt'].map(name=>{
   const file=path.join(folder,name);
   return fs.existsSync(file)?fs.readFileSync(file,'utf8'):null;
  });
  const queued=[],receipts=[],copies=[],host=[];
  const {api,requests,work}=await load(t,'workspace',(body,n)=>{
   const frame=item=>eventFrames(item,body.model);
   const run=command=>frame(syntheticCall('run',{command,seconds:8}));
   if(n===1)return run(names.map(name=>'printf H1 > '+name).join(' && '));
   host.push(values(project));
   copies.push(values(work));
   // The failed command leaves real edits in the PTY but intentionally
   // blocks early collection until another write or command succeeds.
   if(n===2)return run('printf longer-H2 > edited.txt && printf H0 > reverted.txt && rm removed.txt && exit 7');
   const r=api.read(id);
   if(n===4||n===5){
    const s=api.workspaceSyncInfo(r);
    receipts.push([s.state,s.added,s.refreshed,s.conflicts,s.unknown,s.unsent]);
   }
   if(n===3||n===4){
    if(n===3)put('helper.txt','IDE helper');
    else put('same.txt','IDE change');
    const result=n===3?api.syncWorkspace({job_id:id,revision:r.revision,operation_id:randomUUID()}):
     api.syncAuthorizedProject(r,randomUUID(),r.event);
    queued.push(result.state);
    // A read-only tool crosses the request boundary without arming a
    // separate command scan that could mask either explicit receipt.
    return frame(syntheticCall('read_file',{path:'edited.txt'}));
   }
   return frame(message('SYNC_OK'));
  });
  const site=api.localWorkspace({op:'list'}).sites.find(s=>s.provider==='xingchi');
  const bundle='sync-proof';
  const {job_id:id}=api.localWorkspace({op:'save',provider:site.provider,destination:site.destination,bundle,
   assistant_id:'default',folder:project,access:'exec',mode:'auto',task:'Check the project',expected_version:0,operation_id:randomUUID()});
  api.localCollection({op:'set',bundle,mode:'merge',workspace_version:1,after_command:true,expected_version:0,operation_id:randomUUID()});
  const view=new api.DeskSession(id,api.read(id).revision);
  const running=api.attend(id,view);
  try{
   for(let i=0;i<360;i++){
    const r=api.read(id);
    if(r.status==='answered'||r.error)break;
    await delay(70);
   }
   const result=api.read(id);
   assert.equal(result.result?.answer,'SYNC_OK',JSON.stringify([result.status,result.error,result.activity.slice(-4)]));
   assert.equal(result.context.toolRuntime.workspaceSync,3);
   assert.equal(requests.length,5);
   assert.deepEqual(result.result.evidence.filter(x=>x.state==='finished').map(x=>[x.tool,x.code]),
    [['run',0],['run',7],['read_file',undefined],['read_file',undefined]]);
   assert.deepEqual(queued,['queued','queued']);
   assert.deepEqual(receipts,[['done',1,1,[],0,0],['done',0,1,[],0,0]]);
   const installed=['H1','H1','H1','H1',null],changed=['longer-H2','H0',null];
   assert.deepEqual(copies,[installed,[...changed,'H1',null],[...changed,'H1','IDE helper'],[...changed,'IDE change','IDE helper']]);
   assert.deepEqual(host,[installed,installed,['H1','H1','H1','H1','IDE helper'],['H1','H1','H1','IDE change','IDE helper']]);
  }finally{
   api.requestStop(id,'finish');
   await running;
  }
 });

// Run with the real CLI and a synthetic provider. The host project is a
// sibling of the temporary PTY workspace, never a bind of the source tree.
if(import.meta.url===pathToFileURL(process.argv[1]).href&&(!modes.length||modes.includes('workspace')))
 test('官方 CLI 同一终端跨轮，非零退出后独立命令恢复提前写回，次轮增删改和撤销',{timeout:50000},async t=>{
  let mixed,early,begin,elapsed;
  const project=fs.mkdtempSync('/tmp/relay-project-');
  t.after(()=>fs.rmSync(project,{recursive:true,force:true}));
  const at=name=>path.join(project,name);
  const read=name=>fs.readFileSync(at(name),'utf8');
  const git=(...args)=>execFileSync('git',['-C',project,...args],{encoding:'utf8'});
  git('init','-q','--template=');
  fs.writeFileSync(at('source.txt'),'index');
  fs.writeFileSync(at('rolled.txt'),'saved');
  git('add','--','source.txt','rolled.txt');
  fs.writeFileSync(at('source.txt'),'local edit');
  const before=git('diff','--','source.txt');
  assert.match(before,/\+local edit/);
  fs.writeFileSync(at('old.txt'),'obsolete');
  fs.writeFileSync(at('recreated.txt'),'original');
  fs.mkdirSync(at('private'));
  fs.writeFileSync(at('private/only.txt'),'local only');
  const {api,requests,work}=await load(t,'workspace',(body,n)=>{
   const frame=item=>eventFrames(item,body.model);
   const run=command=>frame(syntheticCall('run',{command,seconds:8}));
   if(n===1)return run('exit 7');
   if(n===2){
    assert.equal(read('source.txt'),'local edit');
    return run('printf first > source.txt');
   }
   if(n===3){
    mixed=read('source.txt');
    return frame(message('FIRST'));
   }
   if(n===4){
    begin=performance.now();
    return run('printf second > source.txt && printf added > new.txt && printf worker > rolled.txt && rm old.txt recreated.txt');
   }
   if(n===5){
    elapsed=performance.now()-begin;
    early=[read('source.txt'),fs.existsSync(at('new.txt')),fs.existsSync(at('old.txt'))];
   }
   if(n===6||n===8)return run('test ! -e old.txt && test ! -e recreated.txt && test "$(cat rolled.txt)" = worker');
   return frame(message(n===5?'SECOND':n===7?'THIRD':'FOURTH'));
  });
  const site=api.localWorkspace({op:'list'}).sites.find(s=>s.provider==='xingchi');
  const bundle='sample',stamp={operation_id:randomUUID(),expected_version:0};
  const saved=api.localWorkspace({op:'save',provider:site.provider,destination:site.destination,bundle,
   assistant_id:'default',folder:project,access:'exec',mode:'auto',ignore:'private/',task:'Check the project',...stamp});
  const id=saved.job_id;
  assert.ok(id);
  api.localCollection({op:'set',bundle,mode:'merge',workspace_version:1,after_command:true,delete_files:true,
   delete_after_command:true,expected_version:0,operation_id:randomUUID()});
  const r=api.read(id),view=new api.DeskSession(id,r.revision);
  let ended=false;
  const running=api.attend(id,view).finally(()=>{ended=true});
  const wait=async reply=>{
   for(let i=0;i<260;i++){
    const s=api.read(id);
    if(s.status==='answered'&&s.reply===reply)return s;
    if(ended||s.error)throw Error(JSON.stringify([s.status,s.error,s.activity.slice(-3)]));
    await delay(60);
   }
   throw Error('PTY reply timeout '+requests.length);
  };
  try{
   const first=await wait(1);
   assert.equal(first.result.answer,'FIRST');
   assert.deepEqual(first.result.evidence.filter(x=>x.state==='finished').map(x=>x.code),[7,0]);
   assert.equal(mixed,'first');
   assert.equal(read('source.txt'),'first');
   assert.equal(fs.existsSync(path.join(work,'private/only.txt')),false);
   await delay(2200);
   view.deliver({text:'Continue',operation_id:randomUUID(),expected_version:api.read(id).event});
   const second=await wait(2);
   assert.equal(second.result.answer,'SECOND');
   assert.equal(second.generation,first.generation);
   assert.equal(requests.length,5);
   assert.deepEqual(early,['second',true,false]);
   assert.equal(read('new.txt'),'added');
   console.log('command issued to next upstream request, host changes already visible (ms)',Math.round(elapsed));
   const checkCopy=async(reply,answer)=>{
    view.deliver({text:'Verify the copy '+reply,operation_id:randomUUID(),expected_version:api.read(id).event});
    const current=await wait(reply);
    assert.equal(current.generation,first.generation);
    assert.equal(current.result.answer,answer);
    assert.deepEqual(current.result.evidence.filter(x=>x.state==='finished').map(x=>x.code),[0]);
    return current;
   };
   const third=await checkCopy(3,'THIRD');
   const sync=api.workspaceSyncInfo(third);
   assert.equal(sync.available,true);
   assert.equal(sync.state??'done','done');
   assert.equal(sync.missing_count??0,0);
   assert.deepEqual(sync.conflicts??[],[]);
   assert.equal(third.result.collection.conflicts,0);
   assert.equal(read('rolled.txt'),'worker');
   assert.equal(fs.existsSync(at('recreated.txt')),false);

   // Both IDE operations restore the original bytes. They must still be
   // distinguished from an unchanged host after a confirmed write.
   fs.writeFileSync(at('recreated.txt'),'original',{flag:'wx'});
   git('restore','--worktree','--','rolled.txt');
   const fourth=await checkCopy(4,'FOURTH');
   assert.ok(api.workspaceSyncInfo(fourth).conflicts.includes('recreated.txt'));
   assert.equal(requests.length,9);
   assert.equal(fourth.result.collection.conflicts,2);
   const inspection=api.localCollection({op:'inspect',job_id:id});
   assert.deepEqual(inspection.items.filter(item=>item.conflict).map(item=>item.file).sort(),['recreated.txt','rolled.txt']);
   assert.equal(read('rolled.txt'),'saved');
   assert.equal(read('recreated.txt'),'original');
   api.requestStop(id,'finish');
   await running;
   assert.equal(api.read(id).status,'completed');
   const undo=()=>api.localCollection({op:'undo',job_id:id,batch:api.recentMerge(id).batch,
    confirmed:true,remove_additions:true,operation_id:randomUUID()});
   fs.writeFileSync(at('new.txt'),'new local edit');
   const partial=undo();
   assert.deepEqual(partial.skipped,['new.txt']);
   assert.deepEqual(partial.already.sort(),['recreated.txt','rolled.txt']);
   assert.equal(read('new.txt'),'new local edit');
   assert.equal(read('old.txt'),'obsolete');
   assert.equal(read('source.txt'),'first');
   // Keep the user's version and resolve the skipped path before advancing
   // to the preceding batch. No later host edit may disappear during undo.
   const kept=api.localCollection({op:'undo',job_id:id,batch:partial.batch,confirmed:true,
    keep_local:partial.keepable,operation_id:randomUUID()});
   assert.deepEqual(kept.kept,['new.txt']);
   assert.deepEqual(undo().restored,['source.txt']);
   assert.equal(read('new.txt'),'new local edit');
   assert.equal(read('rolled.txt'),'saved');
   assert.equal(read('recreated.txt'),'original');
   assert.equal(read('source.txt'),'local edit');
   assert.equal(read('private/only.txt'),'local only');
   assert.equal(git('diff','--','source.txt'),before);
  }finally{
   if(!ended)api.requestStop(id,'cancel');
   await running;
  }
 });
