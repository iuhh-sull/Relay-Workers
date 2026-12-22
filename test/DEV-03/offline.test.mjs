import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';

const temp=fs.mkdtempSync(path.resolve('test/DEV-03/policy-'));
const saveEnv=process.env.LOCALAPPDATA;
const fixture=path.join(temp,'fixture.mjs');
let m;
after(()=>{
 m?.closeStorage();
 if(saveEnv===undefined)delete process.env.LOCALAPPDATA;else process.env.LOCALAPPDATA=saveEnv;
 fs.rmSync(temp,{recursive:true,force:true});
});
process.env.LOCALAPPDATA=temp;
const site={baseURL:'https://example.invalid/v1',model:'baseline',secret:'WORKER_SIM_KEY',backend:'codex',effort:'medium'};
fs.writeFileSync(path.join(temp,'profiles.json'),JSON.stringify({
 providers:{sim:site,sdk:{...site,secret:'WORKER_SDK_KEY',backend:'sdk'}},roles:{general:'模拟'}
}));
await build({stdin:{contents:"export * from './src/policy.ts';export {change} from './src/config/records.ts';export * from './src/extensions/runtime.ts';export * from './src/extensions/adapters.ts';export {z} from 'zod';export * from './src/privacy.ts';export {closeStorage} from './src/storage/database.ts';",resolveDir:process.cwd(),loader:'ts'},
 outfile:fixture,bundle:true,platform:'node',format:'esm'});
m=await import(pathToFileURL(fixture));
assert.equal(m.state,path.join(temp,'CodexWorkersV2'));
let seq=0;
const write=(op,expectedVersion,extra={})=>({op,expectedVersion,operationId:'w'+(++seq),...extra});
const cfg=m.configAction,local=m.localConfigAction;
const job=m.jobInput.parse({provider:'sim',approved_providers:['sim','sdk'],classification:'public',task:'模拟内容'});
test('106 项中文规范、类型与引用变化',()=>{
 const schema=fs.readFileSync('src/config/codex-0.177.4.json');
 assert.equal(createHash('sha256').update(schema).digest('hex'),'0b12ffb2a8b29e3e9b9f92f222690fbe92c566d1c122854932ccfd8d62dc2e8f');
 const source=JSON.parse(schema);
 const {items,count}=cfg({op:'catalog'});
 assert.equal(count,106);
 assert.deepEqual(items.map(item=>item.name),Object.keys(source.properties));
 for(const item of items){
  assert.match(item.description,/\p{Script=Han}/u);
  for(const prop of ['type','legal','cliDefault','relayDefault','runtime','cliVersion','channels','inheritance','risk','hotUpdate','restart','evidence'])
   assert.ok(Object.hasOwn(item,prop),item.name+' '+prop);
 }
 assert.deepEqual(m.compareConfigSchema(source).changed,[]);
 source.definitions.ReasoningEffort.minLength=3;
 delete source.properties.windows;
 source.properties.new_field={type:'number'};
 const diff=m.compareConfigSchema(source);
 assert.deepEqual(diff.added,['new_field']);assert.deepEqual(diff.removed,['windows']);
 assert.ok(diff.changed.includes('model_reasoning_effort'));
});
test('配置预览、版本冲突、继承、冻结、回滚与安全导出',()=>{
 assert.deepEqual(cfg({op:'list'}).assistants.map(x=>x.assistant_id),['default']);
 const first=write('create',0,{values:{model:'v1',model_reasoning_effort:'persistent',instructions:'仅限模拟文本'}});
 assert.equal(cfg(first).version,1);
 assert.equal(cfg(first).version,1);
 assert.throws(()=>cfg({...first,values:{model:'v2'}}));
 assert.throws(()=>cfg(write('set',0,{values:{model:'v3'}})));
 assert.equal(cfg({op:'preview',values:{model:'v2'}}).changes[0].before,'v1');
 const snapshot=m.resolveJobConfig(job,'sim');
 assert.equal(snapshot.job.effort,'persistent');
 assert.throws(()=>m.resolveJobConfig(job,'sdk'));
 assert.equal(cfg(write('set',1,{values:{model:'v2',model_reasoning_effort:'ultra'}})).version,2);
 assert.equal(snapshot.job.model,'v1');
 assert.equal(m.resolveJobConfig(job,'sim').job.effort,'ultra');
 assert.equal(m.resolveJobConfig({...job,effort:'low'},'sim').job.effort,'low');
 assert.equal(cfg({op:'diff'}).changes.length,2);
 const exported=cfg({op:'export'});
 assert.ok(!JSON.stringify(exported).includes('仅限模拟文本'));
 cfg(write('import',0,{assistant_id:'import',values:exported.values,cliVersion:exported.cliVersion}));
 assert.equal(cfg({assistant_id:'import'}).values.model,'v2');
 cfg(write('copy',0,{assistant_id:'copy',from:'import'}));
 assert.equal(cfg({assistant_id:'copy'}).values.model,'v2');
 assert.equal(cfg(write('rollback',2,{version:1})).values.model,'v1');
 assert.equal(cfg({op:'history'}).history.length,3);
 assert.throws(()=>cfg(write('set',3,{layer:'local',values:{model:'local'}})));
 local(write('set',3,{layer:'local',values:{model:'local'}}));
 assert.equal(cfg({}).conflicts[0].from,'local');
 assert.equal(cfg(write('set',4,{unset:['model']})).values.model,'local');
 assert.equal(cfg(write('set',5,{values:{model:null}})).values.model,undefined);
 assert.equal(m.resolveJobConfig(job,'sim').job.model,'baseline');
 m.closeStorage();
 assert.ok(!fs.readFileSync(path.join(m.state,'relay.sqlite')).includes('仅限模拟文本'));
 assert.equal(cfg({}).version,6);
});
test('非法规范值、错误通道和认证字段拒绝',()=>{
 for(const values of [{model_reasoning_effort:''},{model_context_window:'1'},{mcp_oauth_callback_port:65536},{unknown:true},{features:{unknown:true}},
   {model_post_turn_compact_threshold_percent:101},{desktop:{password:'mock'}},{instructions:'abc@example.org'},
   {model:'x"y'},{sandbox_mode:'wrong'}]){
  assert.throws(()=>cfg({op:'preview',values}));
 }
 for(const level of ['none','minimal','low','medium','high','xhigh','max','ultra','persistent','local_v2'])
  assert.equal(cfg({op:'preview',values:{model_reasoning_effort:level}}).runtime.model_reasoning_effort,level);
 assert.throws(()=>m.resolveJobConfig(job,'other'));
});
test('新任务按助手版本与来源冻结 CLI 参数，SDK 不误用 CLI 窗口',async()=>{
 const assistant_id='starter';
 const save=(layer,version,values)=>local(write('set',version,{assistant_id,layer,values}));
 save('template',0,{model:'template-model',model_verbosity:'low',model_reasoning_effort:'medium'});
 save('local',1,{model_context_window:32000,model_reasoning_summary:'auto'});
 local(write('set',2,{assistant_id,layer:'project',project_id:'alpha',expectedProjectVersion:0,values:{model:'project-model',hide_agent_reasoning:true}}));
 save('assistant',2,{model:'agent-model',model_reasoning_effort:'ultra',tool_output_token_limit:1024});
 const j=m.jobInput.parse({...job,assistant_id,config_version:3,project_id:'alpha',project_version:1,continuity:{threshold:80},
  cli:{model_verbosity:'high',hide_agent_reasoning:false}});
 const {snapshot:s,job:resolved,capacity}=m.resolveJobConfig(j,'sim');
 assert.deepEqual([s.model,s.effort,s.version,s.project_version,capacity],['agent-model','ultra',3,1,32000]);
 assert.deepEqual(s.cli,{model_context_window:32000,model_verbosity:'high',model_reasoning_summary:'auto',
  tool_output_token_limit:1024,hide_agent_reasoning:false});
 assert.equal(s.sources.model,'assistant');
 assert.equal(s.sources.model_context_window,'local');
 assert.equal(s.sources.hide_agent_reasoning,'task');
 assert.ok(s.conflicts.some(c=>c.key==='model'&&c.from==='project'&&c.to==='assistant'));
 assert.equal(resolved.config_version,undefined);
 const {execFileSync}=await import('node:child_process');
 const args=JSON.parse(execFileSync(process.platform==='win32'?'python':'python3',['-I','-B','-c',[
  "import json, sys, runpy",
  "args=runpy.run_path('release/runtime/sandbox/client.py')['arguments']",
  "print(json.dumps(args(json.load(sys.stdin), 0, 'mock')))"
 ].join('\n')],{input:JSON.stringify(s),encoding:'utf8'}));
 assert.equal(args[args.indexOf('--model')+1],s.model);
 for(const [k,v] of Object.entries({...s.cli,model_reasoning_effort:s.effort}))
  assert.ok(args.includes(k+'='+JSON.stringify(v)),k);
 j.continuity.threshold=50;
 j.cli.hide_agent_reasoning=true;
 assert.equal(s.continuity.threshold,80);
 assert.equal(s.cli.hide_agent_reasoning,false);
 save('assistant',3,{model:null,model_reasoning_effort:null});
 assert.throws(()=>m.resolveJobConfig(j,'sim'),/版本/);
 const sdkJob={...job,provider:'sdk',assistant_id};
 assert.throws(()=>m.resolveJobConfig({...sdkJob,cli:j.cli},'sdk'),/SDK/);
 assert.throws(()=>m.resolveJobConfig(sdkJob,'sim'),/未授权/);
 assert.throws(()=>m.jobInput.parse({...j,cli:{...j.cli,approval_policy:'never'}}));
 const sdk=m.resolveJobConfig(sdkJob,'sdk');
 assert.equal(sdk.capacity,undefined);
 assert.deepEqual(sdk.snapshot.cli,{});
 assert.ok(sdk.snapshot.ignored.includes('model_context_window'));
 assert.equal(sdk.snapshot.sources.model,'provider');
 assert.equal(sdk.snapshot.sources.model_reasoning_effort,'provider');
 assert.equal(sdk.job.effort,'medium');
 assert.throws(()=>m.resolveJobConfig({...sdkJob,effort:'persistent'},'sdk'),/SDK/);
});
const scope={project:'alpha',provider:'sim',source:'tool',tool:'fixture',operation:'read',purpose:'review',resource:'file-a'};
test('范围复用、过期、撤销和本机审批分离',t=>{
 t.mock.timers.enable({apis:['Date'],now:1700000000000});
 const api=m.permissionAction,auth=m.localPermissionAction;
 const expiresAt=Date.now()+1000;
 const {id}=api(write('request',0,{scope,expiresAt})).item;
 assert.throws(()=>api(write('approve',1,{id})));
 assert.equal(api({op:'check',scope}).allowed,false);
 auth(write('approve',1,{id}));
 assert.equal(m.checkPermission('default',scope).allowed,true);
 for(const key of Object.keys(scope))
  assert.equal(m.checkPermission('default',{...scope,[key]:'other'}).allowed,false);
 assert.equal(m.checkPermission('other',scope).allowed,false);
 assert.throws(()=>auth(write('narrow',2,{id,expiresAt:expiresAt+1})));
 auth(write('narrow',2,{id,expiresAt:expiresAt-500}));
 t.mock.timers.tick(500);
 assert.equal(m.checkPermission('default',scope).allowed,false);
});
test('隔离适配器校验固定版本、依赖、扩展启停、权限差异及撤销',()=>{
 const ext=m.extensionAction,local=m.localExtensionAction;
 const manifest={id:'fixture',kind:'skill',version:'1.0.0',source:'mock',description:'模拟',dependencies:['mock'],
  sha256:'a'.repeat(64),permissions:['read'],files:['manual']};
 assert.throws(()=>ext(write('stage',0,{manifest})));
 const {item}=local(write('stage',0,{manifest}));
 assert.equal(item.loaded,false);
 assert.equal(item.skillType,'资料');
 const s={...scope,digest:item.digest};
 const {id}=m.permissionAction(write('request',3,{scope:s,expiresAt:Date.now()+10000})).item;
 m.localPermissionAction(write('approve',4,{id}));
 let invoked=0;
 const run=(deps=['mock'])=>m.invokeExtension('default',manifest,deps,s,()=>++invoked);
 assert.throws(()=>run());
 local(write('enable',1,{id:'fixture'}));
 assert.throws(()=>run([]));
 assert.equal(run(),1);
 local(write('disable',2,{id:'fixture'}));
 assert.throws(()=>run());
 const newer={...manifest,version:'2.0.0',permissions:['read','write']};
 assert.deepEqual(ext({op:'preview',manifest:newer}).changes.permissions,['write']);
 local(write('stage',3,{manifest:newer}));
 local(write('rollback',4,{id:'fixture',version:1}));
 assert.throws(()=>run());
 local(write('enable',5,{id:'fixture'}));
 assert.equal(run(),2);
 m.localPermissionAction(write('revoke',5,{id}));
 assert.throws(()=>run());
 assert.equal(invoked,2);
});
test('局部遮蔽、协议阻断、日志及公开示例',()=>{
 const text='测试通过 36 项\n失败 2 项\n联系人 example@example.com\n失败文件 recovery.test.ts';
 const redacted=m.clean(text);
 assert.equal(m.clean(text),redacted);
 assert.match(redacted,/测试通过 36 项\n失败 2 项\n联系人 \[邮箱-[0-9a-f]+\]\n失败文件 recovery.test.ts/);
 assert.equal(m.clean('spawn_agent followup_task exec_command apply_patch'),'spawn_agent followup_task exec_command apply_patch');
 assert.equal(m.inspectPayload({input:[{role:'user',content:'password=mock-example'}]},false,'').blocked,true);
 assert.equal(m.inspectPayload({input:[{role:'user',content:'https://example.org/article'}]},true,'').blocked,false);
});
test('隔离 CLI 参数生成只读检查，无服务或客户端启动',async()=>{
 const {execFileSync}=await import('node:child_process');
 const script=[
  "import json, runpy",
  "args=runpy.run_path('release/runtime/sandbox/client.py')['arguments']",
  "print(json.dumps([args({'model':'mock','effort':level},0,'fixture') for level in ['ultra','persistent','mock_v2']]))"
 ].join('\n');
 const generated=JSON.parse(execFileSync(process.platform==='win32'?'python':'python3',['-I','-B','-c',script],{encoding:'utf8'}));
 for(const [i,level] of ['ultra','persistent','mock_v2'].entries()){
  assert.ok(generated[i].includes('model_reasoning_effort='+JSON.stringify(level)));
  assert.ok(generated[i].includes('features.plugins=false'));
  assert.ok(generated[i].includes('features.hooks=false'));
  assert.ok(generated[i].includes('web_search="disabled"'));
  assert.ok(generated[i].includes('read-only'));
 }
});

const project={project:'bundle',provider:'sim',purpose:'task-instructions'};
function setupExtension(assistant_id,manifest,scope){
 const local=(op,extra)=>m.localExtensionAction(write(op,m.extensionAction({assistant_id}).version,{assistant_id,...extra}));
 const {item}=local('stage',{manifest});
 const enable=()=>local('enable',{id:manifest.id});
 const disable=()=>local('disable',{id:manifest.id});
 enable();
 const permission=(op,extra)=>m.localPermissionAction(write(op,m.permissionAction({assistant_id}).version,{assistant_id,...extra}));
 const approvedScope={...scope,tool:manifest.id,digest:item.digest};
 const authorize=()=>{
  const {item:{id}}=permission('request',{scope:approvedScope,expiresAt:Date.now()+60000});
  permission('approve',{id});
  return ()=>permission('revoke',{id});
 };
 const inspect=()=>m.extensionAction({assistant_id,op:'inspect',id:manifest.id}).item;
 return {revoke:authorize(),authorize,inspect,enable,disable};
}
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const version={version:'1.0.0',description:'模拟',source:'fixture'};
test('说明类 Skill、Markdown 规则只加载已批准快照，禁止复用撤销或重新启用前的回执',()=>{
 const assistant_id='manuals',ctx={assistant_id,...project};
 const files=new Map();
 const entries=['skill','rules'].map(kind=>{
  const resource=kind==='skill'?'lesson/SKILL.md':'review.md';
  const bytes=Buffer.from('只读说明 '+kind);
  files.set(resource,bytes);
  const meta={...version,id:kind,kind,files:[resource],permissions:['read'],sha256:hash(bytes)};
  return setupExtension(assistant_id,meta,{...project,source:'project',operation:'read',resource});
 });
 assert.ok(entries.every(e=>!e.inspect().loaded));
 assert.equal(m.loadInstructions({...ctx,provider:'other'},files).text,'');
 const loaded=m.loadInstructions(ctx,files);
 assert.equal(loaded.issues.length,0);
 assert.equal(loaded.receipts.length,2);
 assert.match(loaded.text,/只读说明 skill/);
 assert.match(loaded.text,/只读说明 rules/);
 assert.ok(!JSON.stringify(loaded.receipts).includes('.md'));
 assert.ok(entries.every(e=>e.inspect().loaded));
 m.checkInstructionReceipts(ctx,loaded.receipts);
 assert.throws(()=>m.checkInstructionReceipts({...ctx,purpose:'transfer'},loaded.receipts));
 const changed=new Map(files);
 changed.set('review.md',Buffer.from('changed'));
 assert.equal(m.loadInstructions(ctx,changed).receipts.length,1);
 assert.equal(entries[1].inspect().loaded,false);
 entries[0].disable();entries[0].enable();
 assert.throws(()=>m.checkInstructionReceipts(ctx,loaded.receipts));
 const fresh=m.loadInstructions(ctx,files);
 entries[0].revoke();
 assert.equal(entries[0].inspect().loaded,false);
 assert.throws(()=>m.checkInstructionReceipts(ctx,fresh.receipts));
 entries[0].authorize();
 assert.throws(()=>m.checkInstructionReceipts(ctx,fresh.receipts));
});
function adapterFixture(kind,timeoutMs=1000){
 const id=kind+seq,assistant_id='adapter'+seq,artifact=Buffer.from('reviewed-'+id);
 const tool=kind==='rules'?'execpolicy':'echo',operation=kind==='rules'?'check':'read';
 const purpose='test',ctx={...project,purpose,assistant_id};
 const state=setupExtension(assistant_id,{...version,id,kind,tools:[tool],permissions:[operation],sha256:hash(artifact),
  timeoutMs,concurrency:1,dependencies:['fixture']},{...project,purpose,source:kind,operation,resource:tool});
 const bind=(run,extra={})=>m.bindAdapter(ctx,{id,kind,tool,operation,artifact,dependencies:['fixture'],
  input:m.z.strictObject({line:m.z.string().min(1).max(100)}),output:m.z.string(),run,...extra});
 return {...state,bind};
}
test('MCP 按工具、操作和参数限定，撤销后丢弃进行中的结果',async()=>{
 const fixture=adapterFixture('mcp');
 const {bind,revoke,inspect}=fixture;
 for(const extra of [{artifact:Buffer.from('other')},{dependencies:[]},{tool:'other'},{operation:'other'}])
  assert.throws(()=>bind(()=>'',extra));
 let calls=0;
 const run=bind(({line})=>{calls++;return line});
 for(const payload of [{line:'ok',extra:true},{line:123},{line:'x'.repeat(101)},{line:'fake@example.org'}]){
  assert.equal((await run(payload)).ok,false);
 }
 assert.equal(calls,0);
 assert.equal((await run({line:'ok'})).value,'ok');
 assert.equal(inspect().loaded,true);
 const pending=Promise.withResolvers();
 const work=bind(()=>pending.promise)({line:'wait'});
 await Promise.resolve();
 revoke();pending.resolve('ok');
 assert.equal((await work).ok,false);
 assert.equal((await run({line:'ok'})).ok,false);
 assert.equal(inspect().loaded,false);
 assert.equal(calls,1);
});
test('Hook 超时和异常隔离，未结束的回调继续占用并发名额',async()=>{
 const {bind,inspect}=adapterFixture('hook',60);
 const pending=Promise.withResolvers();
 let guard;
 const hanging=bind((args,g)=>{guard=g;return pending.promise});
 const good=bind(()=> 'ok');
 const arg={line:'mock'};
 const first=hanging(arg);
 assert.match((await good(arg)).reason,/并发/);
 assert.match((await first).reason,/超时/);
 assert.ok(guard.signal.aborted);
 assert.throws(guard.assertActive);
 assert.match((await good(arg)).reason,/并发/);
 pending.resolve('late');
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(inspect().loaded,false);
 const result=await bind(()=>{throw Error('fixture-private')})(arg);
 assert.equal(result.ok,false);
 assert.ok(!JSON.stringify(result).includes('fixture-private'));
 assert.equal((await good(arg)).value,'ok');
});
test('插件限制输入输出与取消，执行规则只接受三种标准判定',async()=>{
 const {bind}=adapterFixture('plugin');
 const arg={line:'mock'};
 const stopped=new AbortController();
 stopped.abort();
 assert.equal((await bind(()=> 'ok')(arg,stopped.signal)).started,false);
 assert.equal((await bind(()=> 'x'.repeat(65536))(arg)).ok,false);
 assert.equal((await bind(()=> 'fake@example.org')(arg)).ok,false);
 assert.equal((await bind(()=> 'ok')(arg)).ok,true);
 const rules=adapterFixture('rules');
 for(const value of ['allow','prompt','forbidden'])assert.equal((await rules.bind(()=>value)(arg)).value,value);
 assert.equal((await rules.bind(()=> 'other')(arg)).ok,false);
});

test('同一助手多次加载的回执可在新模块与独立进程复核，拒绝伪造与撤权',async t=>{
 const ctx={assistant_id:'reload',...project};
 const resource='guide.md',bytes=Buffer.from('共享审查说明');
 const entry=setupExtension(ctx.assistant_id,{...version,kind:'skill',id:'guide',permissions:['read'],
  files:[resource],sha256:hash(bytes)},{...project,operation:'read',resource,source:'project'});
 const load=()=>JSON.parse(JSON.stringify(m.loadInstructions(ctx,new Map([[resource,bytes]])).receipts));
 const first=load();
 assert.equal(first.length,1);
 t.mock.timers.enable({apis:['Date'],now:Date.now()+1000});
 const second=load();
 assert.notEqual(first[0].mac,second[0].mac);
 m.checkInstructionReceipts(ctx,first);
 m.closeStorage();
 const next=await import(pathToFileURL(fixture).href+'?reload');
 try{
  for(const receipts of [first,second])next.checkInstructionReceipts(ctx,receipts);
  for(const patch of [{mac:undefined},{mac:'1'.repeat(64)},{at:second[0].at},{sha256:'0'.repeat(64)}])
   assert.throws(()=>next.checkInstructionReceipts(ctx,[{...first[0],...patch}]));
  const {execFileSync}=await import('node:child_process');
  execFileSync(process.execPath,['--input-type=module','-e',[
   "import fs from 'node:fs';",
   "const {ctx,first,second,url}=JSON.parse(fs.readFileSync(0,'utf8'));",
   "const api=await import(url);",
   "for(const set of [first,second])api.checkInstructionReceipts(ctx,set);",
   "api.closeStorage();"
  ].join('\n')],{input:JSON.stringify({ctx,first,second,url:pathToFileURL(fixture).href}),timeout:10000});
  entry.revoke();
  for(const receipts of [first,second])assert.throws(()=>next.checkInstructionReceipts(ctx,receipts));
 }finally{next.closeStorage()}
});

test('旧版未绑定的项目层保留本机，所有新任务、模板复制与导出均不继承',()=>{
 const assistant_id='旧配置';
 const data={project:{model:'old-project',model_verbosity:'high'},template:{model:'template'}};
 m.change('config',{...write('set',0),assistant_id},{},true,()=>({data,result:null}));
 const fields={assistant_id};
 const seen=local({...fields,op:'get'});
 assert.equal(seen.legacy_project,true);
 assert.equal(seen.runtime.model,'template');
 assert.deepEqual(local({...fields,op:'projects'}).legacy_values,data.project);
 assert.throws(()=>cfg({...fields,op:'projects'}));
 assert.throws(()=>local(write('set',1,{assistant_id,layer:'project',values:data.project})),/项目编号/);
 for(const project_id of [undefined,'alpha','beta']){
  const {snapshot:s}=m.resolveJobConfig({...job,assistant_id,project_id},'sim');
  assert.equal(s.legacy_project,true);
  assert.equal(s.model,'template');
  assert.equal(s.cli.model_verbosity,undefined);
  assert.equal(s.project_id,project_id);
 }
 assert.deepEqual(cfg({...fields,op:'export'}).values,data.template);
 assert.deepEqual(cfg(write('copy',0,{assistant_id:'仅复制模板',from:assistant_id})).values,data.template);
 local(write('set',1,{assistant_id,layer:'project',project_id:'chosen',expectedProjectVersion:0,values:data.project}));
 assert.equal(m.resolveJobConfig({...job,assistant_id,project_id:'chosen'},'sim').job.model,'old-project');
 assert.equal(m.resolveJobConfig({...job,assistant_id,project_id:'other'},'sim').job.model,'template');
});
