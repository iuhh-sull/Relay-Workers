import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import Ajv from 'ajv';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {sandbox,desk,until} from '../demo/helpers.mjs';

const write=expected_version=>({expected_version,operation_id:randomUUID()});
const provider='relaytest';
const job={provider,approved_providers:[provider],task:'公开纯文字计算',classification:'public'};
async function setup(t,full=false,deskArgs=[],projectBatch=false){
 const ctx=sandbox(t);
 fs.mkdirSync(path.join(ctx.root,'CodexWorkersV2'));
 // Project tests request several concurrent starts. Do not depend on the
 // previous synthetic task releasing one of the two default seats in time.
 if(projectBatch)fs.writeFileSync(path.join(ctx.root,'CodexWorkersV2/scheduler.json'),
  JSON.stringify({sites:{[provider]:{concurrency:8}}}));
 const profiles=JSON.parse(fs.readFileSync('test/fixtures/profiles.json','utf8'));
 profiles.providers={[provider]:{baseURL:'https://relaytest.example.test/v1',secret:'RELAY_TEST_API_KEY',model:'gpt-6.3-astra'}};
 fs.writeFileSync(path.join(ctx.root,'CodexWorkersV2/profiles.json'),JSON.stringify(profiles));
 const {server,post}=await desk(t,ctx,false,false,deskArgs);
 const env={...ctx.env};
 if(full)env.RELAY_MCP_PROFILE='full';
 else delete env.RELAY_MCP_PROFILE;
 const client=new Client({name:'intent-check',version:'1'});
 const transport=new StdioClientTransport({command:process.execPath,args:[server],cwd:ctx.root,env,stderr:'pipe'});
 t.after(()=>client.close());
 await client.connect(transport);
 const tools=(await client.listTools()).tools;
 const ajv=new Ajv({strict:false,validateFormats:false});
 const check=Object.fromEntries(tools.map(tool=>[tool.name,ajv.compile(tool.inputSchema)]));
 const call=async(name,args={},fail=false,options={})=>{
  const key='worker_'+name;
  if(check[key]&&!fail)assert.ok(check[key](args),key+' '+JSON.stringify(check[key].errors));
  const reply=await client.callTool({name:key,arguments:args},undefined,options);
  assert.equal(!!reply.isError,fail,key+' '+reply.content[0].text.slice(0,300));
  return JSON.parse(reply.content[0].text);
 };
 return {tools,check,call,post,client};
}

test('默认十二个意图在同一 MCP 会话执行真实派单、续作、进度通知、诊断、核验、取消和防重',async t=>{
 const {tools,check,call,post}=await setup(t);
 assert.deepEqual(tools.map(v=>v.name),['worker_discover','worker_spawn','worker_wait','worker_inspect','worker_message',
  'worker_control','worker_panel','worker_admin','worker_memory','worker_run','worker_continue','worker_collect']);
 const list=await call('discover');
 assert.ok(list.providers.some(v=>v.id===job.provider));
 const registeredBundle='known-bundle';
 fs.mkdirSync(path.join(list.inbox,registeredBundle),{recursive:true});
 const withBundle=await call('discover',{view:'list'});
 assert.ok(withBundle.bundles.includes(registeredBundle));
 assert.ok(withBundle.providers.every(v=>Number.isInteger(v.provider_budget.occupied)&&Array.isArray(v.provider_budget.occupied_job_ids)));
 assert.equal((await call('discover',{view:'capabilities'})).count,106);
 assert.equal((await call('discover',{view:'health',check_sandbox:false})).sandbox,null);
 assert.ok((await call('discover',{view:'assistants'})).assistants.length);
 const absent=await call('status',{},true);
 assert.match(absent.message,/tools\/list/);
 const reject=await call('spawn',{...job,provider:'unknown',...write(0)},true);
 assert.deepEqual(new Set(reject.available_providers),new Set(list.providers.map(v=>v.id)));
 assert.ok(!JSON.stringify(reject).includes('https://'));
 assert.equal(check.worker_spawn(job),false);
 const original={...job,...write(0)};
 const r=await call('spawn',original);
 assert.equal(r.status,'awaiting_confirmation');
 assert.match(r.confirmation_hint,/核对页/);
 assert.deepEqual(r.workbench_shortcuts,['新建任务 → 副本内执行','设置 → 保存位置与 WSL','设置 → 站点与限额']);
 const conflicting=await call('spawn',{...job,workspace:'isolated-copy',classification:'approved-copy',bundle:registeredBundle,
  file_access:'write',selected_files:[{file:'project.ts'}],tools:['filesystem','shell'],...write(0)},true);
 assert.equal(conflicting.code,'INVALID_TASK_POLICY');
 assert.ok(conflicting.issues.some(i=>i.fields.includes('file_access')&&i.fields.includes('tools')&&i.allowed.length));
 const missingBundle=await call('spawn',{...job,workspace:'isolated-copy',classification:'approved-copy',
  selected_files:[{file:'project.ts'}],tools:['filesystem'],...write(0)},true);
 assert.ok(missingBundle.issues.some(i=>i.fields.includes('selected_files')&&i.fields.includes('bundle')));
 assert.equal((await call('spawn',original)).job_id,r.job_id);
 const ref={job_id:r.job_id};
 assert.equal((await call('inspect',ref)).event,r.event);
 assert.equal((await call('inspect',{...ref,view:'events'})).last_event,r.event);
 assert.equal((await call('inspect',{...ref,view:'usage'})).job_id,r.job_id);
 assert.equal((await call('inspect',{...ref,view:'diagnostics'})).job_id,r.job_id);
 assert.equal((await call('inspect',{...ref,view:'result'})).job_id,r.job_id);
 for(const view of ['review','verify']){
  const report=await call('inspect',{...ref,view,op:'inspect'});
  assert.equal(report.job_id,r.job_id);
 }
 assert.match((await call('panel',ref)).url,new RegExp(r.job_id+'$'));
 const update={...ref,message:'补充要求',...write(r.event)};
 const v=await call('message',update);
 assert.ok(v.event>r.event);
 assert.equal((await call('message',update)).event,v.event);
 const stale=await call('control',{op:'cancel',...ref,...write(r.event)},true);
 assert.equal(stale.current_event,v.event);
 assert.equal(stale.status,v.status);
 const missing=await call('control',{op:'cancel',...ref,operation_id:randomUUID()},true);
 assert.equal(missing.current_event,v.event);
 assert.ok(missing.issues.some(i=>i.path==='expected_version'));
 assert.equal((await call('message',{...ref,op:'list'})).queue.length,0);
 assert.ok((await call('message',{op:'jobs'})).jobs);
 const progress=[];
 const timeout=await call('wait',{...ref,after_event:v.event,seconds:6},false,{onprogress:value=>progress.push(value)});
 assert.equal(timeout.timed_out,true);
 assert.ok(progress.length>=2,JSON.stringify(progress));
 assert.ok(progress[0].progress<progress[1].progress);
 assert.ok(progress.every(p=>!JSON.stringify(p).includes(r.job_id)));
 const invalidOp=await call('admin',{area:'permissions',params:{op:'sensitive-value'}},true);
 assert.ok(invalidOp.issues.some(i=>i.path==='params.op'&&i.values.includes('request')));
 assert.ok(!JSON.stringify(invalidOp).includes('sensitive-value'));
 const admin=(area,params)=>call('admin',{area,params});
 const assistant_id='助理'+randomUUID();
 assert.equal((await admin('create',{assistant_id,...write(0)})).version,1);
 assert.equal((await admin('config',{assistant_id,op:'get'})).version,1);
 assert.deepEqual((await admin('permissions',{assistant_id,op:'list'})).items,[]);
 assert.deepEqual((await admin('extensions',{assistant_id,op:'list'})).items,[]);
 assert.ok((await admin('components',{action:'list'})).registered);
 const note=await call('memory',{...ref,op:'add',text:'合成记录',...write(0)});
 assert.equal((await call('memory',{...ref,op:'get',id:note.id})).text,'合成记录');
 assert.equal((await call('memory',ref)).items.length,1);
 assert.equal((await call('control',{...ref,op:'status'})).status,'awaiting_confirmation');
 const cancel={...ref,op:'cancel',...write(v.event)};
 assert.equal((await call('control',cancel)).status,'cancelled');
 assert.equal((await call('control',cancel)).status,'cancelled');
 assert.equal((await call('wait',{job_ids:[r.job_id],seconds:1})).status,'cancelled');
 const many=await call('spawn',{op:'batch',jobs:[job,{...job,task:'分支二'}],...write(0)});
 assert.equal(many.length,2);
 const queued=await call('spawn',{op:'enqueue',job,depends_on:[many[0].job_id],...write(0)});
 assert.equal(queued.status,'queued');
 const jobs=(await post('list')).jobs;
 assert.equal(jobs.length,4);
 for(const {id,status} of jobs)if(status!=='cancelled')await post('cancel',{id});
});

test('full 兼容模式暴露 40 项，四个判别工具声明各分支字段与必填约束',async t=>{
 const {tools,check}=await setup(t,true);
 assert.equal(tools.length,40);
 const disabled={assistant_config:'projects',worker_permissions:'approve',worker_extensions:'enable',worker_memory:'cleanup'};
 for(const [name,op] of Object.entries(disabled)){
  const schema=tools.find(t=>t.name===name).inputSchema;
  assert.ok(schema.properties.op.enum.length>=3);
  assert.ok(!schema.properties.op.enum.includes(op));
  assert.equal(check[name]({op}),false);
 }
 assert.equal(check.worker_permissions({op:'request',...write(0)}),false);
 assert.equal(check.worker_extensions({op:'preview'}),false);
 assert.equal(check.worker_memory({op:'add',job_id:randomUUID(),...write(0)}),false);
 assert.equal(check.assistant_config({op:'copy',...write(0)}),false);
});

test('project 意图用任务与新目录创建提案，复用项目只需名称与任务',async t=>{
 const {call,post}=await setup(t)
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'project-proposal-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'main.py'),'print(42)')
 const proposal={op:'project',folder,bundle:'world',provider:job.provider,task:job.task,...write(0)}
 const pending=await call('spawn',proposal)
 assert.equal(pending.status,'awaiting_confirmation')
 assert.equal(pending.project_proposed,true)
 assert.equal(JSON.stringify(pending).includes(folder),false)
 const d=await post('detail',{id:pending.job_id})
 const site=(await call('discover')).providers.find(p=>p.id===job.provider)
 const receipt=await post('action',{action:'local_workspace',op:'save',folder,bundle:'world',
  provider:job.provider,destination:site.destination,mode:'confirm',access:'write',
  draft:{job_id:d.job_id,revision:d.revision,expected_version:d.event},...write(0)})
 assert.equal(receipt.job_id,d.job_id)
 const next=await call('spawn',{op:'project',task:job.task,bundle:'world',...write(0)})
 assert.equal(next.status,'awaiting_confirmation')
 assert.equal((await post('detail',{id:next.job_id})).level,'write')
})

for(const full of [false,true])test((full?'full':'精简')+' stdio 协作板按游标收发短消息，不污染任务队列',async t=>{
 const hold='import {mock} from "node:test"; mock.timers.enable({apis:["setInterval"]})'
 const {tools,post,check,call,client}=await setup(t,full,['--import','data:text/javascript,'+encodeURIComponent(hold)],true)
 assert.equal(tools.length,full?40:12)
 const tool=full?'queue':'message',valid=check['worker_'+tool]
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'project-board-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'seed.txt'),'PRIVATE_INPUT')
 const bundle='board',local=args=>post('action',{action:'local_workspace',bundle,...args})
 const {destination}=(await post('action',{action:'local_workspace',op:'list'})).sites.find(s=>s.provider===provider)
 const {version}=await local({op:'save',folder,provider,destination,mode:'auto',access:'write',...write(0)})
 const create=task=>local({op:'use',task,...write(version)})
 const a=await create('PRIVATE_TASK_A'),b=await create('PRIVATE_TASK_B')
 assert.ok(a.job_id&&b.job_id&&a.job_id!==b.job_id)
 const send={op:'post',job_id:a.job_id,to_job_id:b.job_id,kind:'question',summary:'接口是否就绪？',operation_id:randomUUID()}
 const read={op:'board',job_id:b.job_id,after_cursor:0,limit:1}
 for(const args of [send,read])assert.ok(valid(args),JSON.stringify(valid.errors))
 for(const key of ['job_id','operation_id','kind','summary']){
  const missing={...send}
  delete missing[key]
  assert.equal(valid(missing),false,key)
 }
 for(const args of [{...send,kind:'chat'},{...send,summary:'x'.repeat(241)},{...send,message:'send'},
   {...send,after_cursor:0},{...read,after_cursor:-1},{...read,limit:51},{...read,summary:'send'},
   {op:'list',job_id:b.job_id,after_cursor:0}]){
  assert.equal(valid(args),false,JSON.stringify(args))
  await call(tool,args,true)
 }
 const trust='untrusted_worker_output',first=await call(tool,send)
 assert.ok(first.id&&Number.isSafeInteger(first.cursor)&&first.cursor>0)
 assert.equal(first.content_trust,trust)
 assert.deepEqual(await call(tool,send),first)
 await call(tool,{...send,summary:'changed'},true)
 const second=await call(tool,{op:'post',job_id:a.job_id,kind:'progress',summary:'接口完成',operation_id:randomUUID()})
 assert.ok(second.cursor>first.cursor)
 const localPage=await post('action',{action:'local_project_board',job_id:b.job_id,limit:1})
 assert.equal(localPage.available,true)
 assert.equal(localPage.items[0].summary,send.summary)
 assert.equal(localPage.next_cursor,first.cursor)
 assert.equal(localPage.has_more,true)
 assert.equal(localPage.content_trust,trust)
 assert.equal(tools.some(t=>t.name==='local_project_board'),false)
 const blocked=await client.callTool({name:'local_project_board',arguments:{job_id:b.job_id}})
 assert.equal(blocked.isError,true)
 assert.ok(!JSON.stringify(blocked).includes(send.summary))
 const page=await call(tool,read)
 assert.equal(page.content_trust,trust)
 assert.equal(page.has_more,true)
 assert.equal(page.next_cursor,first.cursor)
 assert.ok(page.items[0].at)
 assert.deepEqual(page.items,[{id:first.id,cursor:first.cursor,bundle,from_job_id:a.job_id,to_job_id:b.job_id,
  kind:send.kind,summary:send.summary,at:page.items[0].at,content_trust:trust}])
 const next=await call(tool,{...read,after_cursor:page.next_cursor})
 assert.equal(next.has_more,false)
 assert.equal(next.next_cursor,second.cursor)
 assert.deepEqual(next.items.map(row=>row.id),[second.id])
 assert.equal(next.items[0].content_trust,trust)
 assert.doesNotMatch(JSON.stringify([first,second,page,next]),/PRIVATE_|project-board-|seed\.txt/)
 const c=await create('PRIVATE_TASK_C')
 const many={op:'post_many',job_id:a.job_id,to_job_ids:[b.job_id,c.job_id],
  kind:'handoff',summary:'请复查接口',operation_id:randomUUID()}
 assert.ok(valid(many),JSON.stringify(valid.errors))
 for(const patch of [{to_job_id:b.job_id},{delivery:'auto'},{to_job_ids:[b.job_id]},
  {to_job_ids:[b.job_id,b.job_id]},{to_job_ids:Array.from({length:9},()=>randomUUID())}]){
  assert.equal(valid({...many,...patch}),false,JSON.stringify(patch))
  await call(tool,{...many,...patch},true)
 }
 const sent=await call(tool,many)
 assert.equal(sent.content_trust,trust)
 assert.deepEqual(sent.receipts.map(r=>r.to_job_id),many.to_job_ids)
 assert.deepEqual(await call(tool,many),sent)
 for(const entry of sent.receipts){
  const only=await call(tool,{...read,job_id:entry.to_job_id,after_cursor:second.cursor})
  assert.deepEqual(only.items.map(x=>[x.id,x.to_job_id,x.summary]),[[entry.id,entry.to_job_id,many.summary]])
  assert.equal(only.has_more,false)
  assert.ok(!JSON.stringify(only).includes(entry.to_job_id===b.job_id?c.job_id:b.job_id))
  assert.deepEqual((await call(tool,{op:'list',job_id:entry.to_job_id})).queue,[])
 }
})

test('worker_control sync 只向自动授权的项目添加新文件，回执幂等且不返回路径',async t=>{
 // Keep this synthetic site's draft offline while checking explicit sync.
 // Only freeze recurring timers in the desk child. MCP and HTTP timeouts stay live.
 const hold='import {mock} from "node:test"; mock.timers.enable({apis:["setInterval"]})'
 const {call,post}=await setup(t,false,['--import','data:text/javascript,'+encodeURIComponent(hold)])
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'project-sync-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 const old='initial-file.txt',added='local-only-name.txt'
 fs.writeFileSync(path.join(folder,old),'original')
 const {destination}=(await call('discover')).providers.find(p=>p.id===job.provider)
 const grant=mode=>post('action',{action:'local_workspace',op:'save',folder,bundle:'sync-'+mode,
  task:job.task,provider:job.provider,destination,mode,access:'write',...write(0)})
 const auto=await grant('auto'),confirm=await grant('confirm')
 const unbound=await call('spawn',{op:'project',task:job.task,provider:job.provider,folder,bundle:'not-bound',...write(0)})
 const detail=task=>post('detail',{id:task.job_id,view:'inputs'})
 const sync=task=>({op:'sync',job_id:task.job_id,...write(task.event)})
 const before=await detail(auto)
 assert.deepEqual(before.inputs.map(x=>x.file),[old])
 const unknown=await call('message',{op:'receipt',job_id:auto.job_id,operation_id:randomUUID()})
 assert.equal(unknown.state,'unknown')
 assert.equal(unknown.delivered,false)
 fs.writeFileSync(path.join(folder,old),'modified on host')
 fs.writeFileSync(path.join(folder,added),'new data')
 const privateNames=reply=>{
  const body=JSON.stringify(reply)
  for(const name of [path.basename(folder),old,added])assert.ok(!body.includes(name))
 }
 for(const task of [confirm,unbound]){
  const prior=await detail(task)
  const denied=await call('control',sync(prior),true)
  assert.equal(denied.code,'TASK_ERROR')
  const deniedMessage=await call('message',{delivery:'auto',job_id:prior.job_id,message:'continue',...write(prior.event)},true)
  assert.equal(deniedMessage.code,'TASK_ERROR')
  privateNames(denied)
  const after=await detail(task)
  assert.deepEqual(after.inputs,prior.inputs)
  assert.equal(after.event,prior.event)
 }
 const request=sync(await detail(auto)),receipt=await call('control',request)
 assert.equal(receipt.ok,true)
 assert.equal(receipt.job_id,auto.job_id)
 assert.equal(receipt.operation_id,request.operation_id)
 assert.equal(receipt.state,'done')
 assert.equal(receipt.added,1)
 assert.equal(typeof receipt.conflicts,'number')
 privateNames(receipt)
 const after=await detail(auto)
 assert.deepEqual(after.inputs.map(x=>x.file).sort(),[old,added].sort())
 assert.equal(receipt.refreshed,1)
 assert.notDeepEqual(after.inputs.find(x=>x.file===old),before.inputs[0])
 assert.ok(after.revision>before.revision)
 assert.deepEqual(await call('control',request),receipt)
 assert.equal((await detail(auto)).event,after.event)
 const status=await call('control',{op:'status',job_id:auto.job_id})
 assert.equal(status.workspace_sync.operation,receipt.operation)
 assert.equal(status.workspace_sync.added,1)
 privateNames(status.workspace_sync)
})

test('项目一次全开授权，复用时自动执行和搜索，单次可收紧且不扩大旧授权',async t=>{
 const {call,post}=await setup(t,false,[],true)
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'project-all-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'main.py'),'print(42)')
 const project={op:'project',task:'check project',bundle:'all'}
 const pending=await call('spawn',{...project,folder,provider:job.provider,...write(0)})
 const d=await post('detail',{id:pending.job_id})
 assert.equal(d.project_proposal.public_search,false)
 assert.equal(d.network,'disabled')
 assert.equal(d.inputs.length,0)
 assert.equal(pending.auto_start_requested,false)
 const site=(await call('discover')).providers.find(p=>p.id===job.provider)
 const grant={action:'local_workspace',op:'save',folder,bundle:project.bundle,
  provider:job.provider,destination:site.destination,mode:'auto',access:'exec'}
 const attached=await post('action',{...grant,public_search:true,
  draft:{job_id:d.job_id,revision:d.revision,expected_version:d.event},...write(0)})
 const approved=await post('detail',{id:attached.job_id})
 assert.deepEqual(approved.task_scope.tools,['filesystem','shell','research'])
 assert.equal(approved.task_scope.network,'public-search')
 assert.equal(approved.level,'exec')
 assert.ok(!approved.command_review)
 const list=(await call('discover')).workspaces
 assert.equal(list.find(x=>x.bundle===project.bundle).public_search,true)
 const next=await call('spawn',{...project,...write(0)})
 assert.equal(next.auto_start_requested,true)
 assert.equal(next.task_scope.network,'public-search')
 const on=await call('spawn',{...project,access:'read',network:'public-search',selected_files:[{file:'main.py'}],...write(0)})
 assert.equal(on.task_scope.network,'public-search')
 assert.deepEqual(on.task_scope.tools,['filesystem','research'])
 assert.equal(on.auto_start_requested,true)
 await call('spawn',{...project,public_search:false,network:'public-search',...write(0)},true)
 const off=await call('spawn',{...project,public_search:false,...write(0)})
 assert.equal(off.task_scope.network,'disabled')
 await post('action',{...grant,bundle:'old',...write(0)})
 await call('spawn',{...project,bundle:'old',public_search:true,...write(0)},true)
 const old=await call('spawn',{...project,bundle:'old',...write(0)})
 assert.equal(old.task_scope.network,'disabled')
})

test('同号追问重取送达和当前状态，取消后仍能查询原回执，不重复入队',async t=>{
 const {call,post}=await setup(t)
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'replay-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'main.py'),'print(3)')
 const site=(await call('discover')).providers.find(p=>p.id===provider)
 const grant={action:'local_workspace',op:'save',folder,bundle:'again',provider,destination:site.destination,access:'read'}
 await post('action',{...grant,mode:'confirm',...write(0)})
 const {job_id}=await call('run',{bundle:'again',task:'read only',operation_id:randomUUID()})
 await post('action',{...grant,mode:'auto',...write(1)})
 const params={job_id,message:'check again',operation_id:randomUUID(),wait_ms:0}
 const first=await call('continue',params)
 const replay=await call('continue',params)
 assert.ok(first.message_id)
 assert.equal(replay.message_id,first.message_id)
 assert.equal(replay.deduplicated,true)
 assert.equal(replay.event,first.event)
 assert.deepEqual(replay.workspace_sync,first.workspace_sync)
 assert.deepEqual(replay.project_sync,first.project_sync)
 for(const key of ['status','next'])assert.equal(replay[key],first[key])
 await post('cancel',{id:job_id})
 const last=await call('continue',params)
 assert.equal(last.status,'cancelled')
 assert.equal(last.next,'worker_inspect')
 assert.equal(last.message_id,first.message_id)
 // The desk can defer the queued message between two reads after cancellation.
 // Verify both transitions and the single queue entry before comparing cursors.
 const events=await until(async()=>{
  const page=await call('inspect',{job_id,view:'events',after_event:0})
  return page.events.some(e=>e.kind==='message.deferred')&&page.events
 })
 const queued=events.filter(e=>e.kind==='message.queued')
 assert.deepEqual(queued.map(e=>e.message_id),[first.message_id])
 const changes=events.filter(e=>e.event>first.event)
 assert.deepEqual(changes.map(e=>[e.kind,e.phase]),[
  ['task.updated','cancelled'],['message.deferred','cancelled']
 ])
 assert.equal(changes[1].message_id,first.message_id)
 assert.ok(changes.some(e=>e.event===last.event))
 const settled=await call('continue',params)
 const current=await call('inspect',{job_id})
 assert.equal(settled.message_id,first.message_id)
 assert.equal(settled.deduplicated,true)
 assert.equal(settled.status,'cancelled')
 assert.equal(settled.event,changes[1].event)
 assert.equal(settled.event,current.event)
 await call('continue',{...params,operation_id:randomUUID()},true)
})

test('信任工作区后一次导入项目说明，复用和同步遵守范围，取消信任恢复手选',async t=>{
 const {call,post}=await setup(t,false,[],true)
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'trusted-project-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 const add=(file,text='Project text')=>{
  fs.mkdirSync(path.dirname(path.join(folder,file)),{recursive:true})
  fs.writeFileSync(path.join(folder,file),text)
 }
 const docs=['AGENTS.md','MEMORY.md','docs/agents.md','RULES.md','rules/ui/style.md','skills/draw/SKILL.md','.agents/skills/paint/SKILL.md']
 for(const file of [...docs,'main.py','private/AGENTS.md','.agents/local.txt'])add(file)
 add('.relayignore','private/\n')
 const {provider}=job,bundle='trusted',task='复核项目'
 const {destination}=(await call('discover')).providers.find(p=>p.id===provider)
 const local=(op,args)=>post('action',{action:'local_workspace',op,...args})
 const save=(version,changes)=>local('save',{folder,bundle,provider,destination,mode:'confirm',access:'read',
  include_skills:false,...changes,...write(version)})
 const spawn=(args={},deny=false)=>call('spawn',{op:'project',bundle,task,...args,...write(0)},deny)
 const detail=r=>post('detail',{id:r.job_id})
 const names=async r=>(await detail(r)).inputs.map(i=>i.file).sort()
 const expected=[...docs,'main.py'].sort()
 const before=await save(0,{task})
 assert.deepEqual(await names(before),['main.py'])
 const preview=await local('preview',{folder,bundle,trust_instructions:true,include_skills:false})
 assert.deepEqual(preview.files.sort(),expected)
 const trusted=await save(1,{trust_instructions:true,task})
 assert.deepEqual(await names(trusted),expected)
 assert.match((await detail(trusted)).preview,/修改前先阅读/)
 const listing=(await call('discover')).workspaces.find(w=>w.bundle===bundle)
 assert.equal(listing.trust_instructions,true)
 assert.equal(listing.public_search,false)
 assert.ok(!JSON.stringify(listing).includes('AGENTS.md'))
 assert.deepEqual((await local('list')).items[0].notes,[])
 const sync=await post('action',{action:'local_workspace_sync',job_id:before.job_id,revision:before.revision,operation_id:randomUUID()})
 assert.equal(sync.added,docs.length)
 assert.deepEqual(await names(before),expected)
 add('new/MEMORY.md')
 fs.unlinkSync(path.join(folder,'RULES.md'))
 const updated=expected.filter(x=>x!=='RULES.md').concat('new/MEMORY.md').sort()
 assert.deepEqual(await names(await local('use',{bundle,task,...write(2)})),updated)
 assert.deepEqual(await names(await spawn()),updated)
 assert.deepEqual(await names(await spawn({selected_files:[{file:'new/MEMORY.md'}]})),['new/MEMORY.md'])
 await spawn({selected_files:[{file:'private/AGENTS.md'}]},true)
 await save(2,{trust_instructions:false,notes:['AGENTS.md']})
 const previous=await detail(trusted)
 assert.equal(previous.scope_conflict,undefined)
 assert.match(previous.workspace_notice,/原副本/)
 assert.equal(previous.workspace_sync?.available??false,false)
 assert.equal((await call('inspect',{job_id:trusted.job_id})).workspace_notice,previous.workspace_notice)
 await post('action',{action:'local_workspace_sync',job_id:trusted.job_id,revision:trusted.revision,operation_id:randomUUID()},400)
 assert.deepEqual(await names(await spawn()),['AGENTS.md','main.py'])
 await spawn({selected_files:[{file:'MEMORY.md'}]},true)
 await save(3,{trust_instructions:true,file_scope:['main.py','MEMORY.md']})
 assert.deepEqual(await names(await spawn()),['MEMORY.md','main.py'])
 await spawn({selected_files:[{file:'AGENTS.md'}]},true)
})

test('首次派单可限定文件，复用或更新授权不扩到目录，清单外文件与全量同步均被拒绝',async t=>{
 const {call,post}=await setup(t,false,[],true)
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'scoped-project-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 const {provider}=job,bundle='file-list',task='Check Blender mesh'
 const {destination}=(await call('discover')).providers.find(p=>p.id===provider)
 const project={op:'project',bundle,task}
 const selected_files=[{file:'scripts/mesh.py'},{file:'test.py'}]
 const propose=files=>({...project,provider,folder,selected_files:files,...write(0)})
 await call('spawn',propose([{file:'../test.py'}]),true)
 const proposal=await call('spawn',propose(selected_files))
 assert.match(proposal.confirmation_hint,/2 个文件/)
 const detail=async r=>post('detail',{id:r.job_id,view:'inputs'})
 const d=await detail(proposal)
 assert.deepEqual(d.inputs,[])
 assert.deepEqual(d.project_proposal.selected_files,selected_files)
 fs.mkdirSync(path.join(folder,'scripts'))
 for(const file of ['scripts/mesh.py','outside.py','test.py'])fs.writeFileSync(path.join(folder,file),'print(42)')
 const action='local_workspace'
 const save={action,op:'save',provider,destination,folder,bundle,mode:'auto',access:'exec'}
 const draft={job_id:d.job_id,revision:d.revision,expected_version:d.event}
 const attached=await post('action',{...save,draft,...write(0)})
 const names=async task=>(await detail(task)).inputs.map(item=>item.file).sort()
 assert.deepEqual(await names(attached),selected_files.map(item=>item.file))
 const listing=(await call('discover')).workspaces.find(w=>w.bundle===bundle)
 assert.equal(listing.files_only,true)
 assert.equal(JSON.stringify(listing).includes('mesh.py'),false)
 await post('action',{...save,public_search:true,...write(1)})
 const preview=await post('action',{action,op:'preview',folder,bundle})
 assert.deepEqual(preview.files.sort(),selected_files.map(item=>item.file))
 const spawn=(args={},deny=false)=>call('spawn',{...project,...args,...write(0)},deny)
 const next=await spawn({network:'public-search'})
 assert.equal(next.auto_start_requested,true)
 assert.deepEqual(await names(next),selected_files.map(item=>item.file))
 const one=await spawn({selected_files:[selected_files[0]],access:'read',network:'disabled'})
 assert.deepEqual(await names(one),['scripts/mesh.py'])
 await spawn({selected_files:[{file:'outside.py'}]},true)
 await call('control',{op:'sync',job_id:next.job_id,...write((await detail(next)).event)},true)
 await post('action',{...save,file_scope:['test.py'],...write(2)})
 assert.deepEqual(await names(await spawn()),['test.py'])
 await spawn({selected_files:[selected_files[0]]},true)
})

test('项目搜索授权可解锁原工作区任务，搜索开关受限于当前授权、站点与助手上限',async t=>{
 const {call,post}=await setup(t)
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'project-search-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'mesh.py'),'print(42)')
 fs.writeFileSync(path.join(folder,'outside.py'),'print(0)')
 const {provider}=job,bundle='studio'
 const {destination}=(await call('discover')).providers.find(p=>p.id===provider)
 const project={op:'project',bundle,task:'Check Blender API'}
 const proposed=await call('spawn',{...project,folder,provider,network:'public-search',...write(0)})
 assert.equal(proposed.task_scope.network,'disabled')
 assert.equal(proposed.public_search,true)
 const save=(version,public_search)=>post('action',{action:'local_workspace',op:'save',bundle,folder,
  mode:'confirm',access:'exec',provider,destination,public_search,...write(version)})
 await save(0,false)
 await call('spawn',{...project,network:'public-search',...write(0)},true)
 const {job_id}=await call('spawn',{...project,access:'read',...write(0)})
 const detail=()=>post('detail',{id:job_id})
 const action='local_task_tools'
 const get=()=>post('action',{action,job_id,op:'get'})
 const set=(s,on,code=200)=>post('action',{action,job_id,op:'set',choice:{...s.requested,web_search:on},
  policy_version:s.version,revision:s.revision,confirmed:true,...write(s.event)},code)
 const locked=await get()
 assert.equal(locked.max.web_search,false)
 assert.match(locked.search_block,/项目设置/)
 await set(locked,true,400)
 await save(1,true)
 const available=await get()
 assert.equal(available.max.web_search,true)
 assert.equal(available.requested.web_search,false)
 await set(available,true)
 assert.equal((await detail()).network,'public-search')
 await set(await get(),false)
 assert.equal((await detail()).network,'disabled')
 const narrowed=await call('spawn',{...project,network:'disabled',selected_files:[{file:'mesh.py'}],...write(0)})
 const chosen=await post('detail',{id:narrowed.job_id})
 assert.deepEqual(chosen.inputs.map(f=>f.file),['mesh.py'])
 assert.equal(chosen.network,'disabled')
 await call('control',{op:'sync',job_id:chosen.job_id,...write(chosen.event)},true)
 const ceiling=(expectedVersion,policy)=>post('action',{action:'local_assistant_ceiling',op:'save',assistant_id:'default',
  expectedVersion,operationId:randomUUID(),policy})
 await ceiling(0,{providers:[provider],max_access:'exec',allow_whole_bundle:true,public_search:false})
 assert.equal((await get()).max.web_search,false)
 await set(await get(),true,400)
 await call('spawn',{...project,network:'public-search',...write(0)},true)
 await ceiling(1,null)
 await set(await get(),true)
 await save(2,false)
 assert.equal((await get()).max.web_search,false)
 assert.equal((await detail()).network,'disabled')
 await save(3,true)
 assert.equal((await get()).max.web_search,false,'授权收回再开启不能复活旧授权')
})

test('高层派单、同站核对、参数兼容性和安全的重试格式',async t=>{
 const {call,check,post}=await setup(t);
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'workflow-'));
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
 fs.writeFileSync(path.join(folder,'main.py'),'print(42)');
 const {provider,task}=job;
 const bundle='workflow',proposal={task,mode:'confirm',folder,approved_providers:[provider],fallback:false,operation_id:randomUUID()};
 const pending=await call('run',proposal);
 assert.ok(pending.project_configured);
 assert.equal(pending.project_proposed,false);
 assert.equal(pending.status,"awaiting_confirmation");
 assert.equal((await call('run',proposal)).job_id,pending.job_id);
 assert.equal((await call('control',{op:'recover',job_id:pending.job_id,...write(pending.event)})).replayed,false);
 await post('cancel',{id:pending.job_id});
 const {destination}=(await call('discover')).providers.find(p=>p.id===provider);
 const source={op:'save',folder,bundle,provider,destination,mode:'confirm',access:'write'};
 await post('action',{action:'local_workspace',...source,...write(0)});
 const params={bundle,task,approved_providers:[provider],fallback:false,selected_files:['main.py'],operation_id:randomUUID()};
 const r=await call('run',params);
 assert.equal(r.status,'awaiting_confirmation');
 assert.equal((await call('run',params)).job_id,r.job_id);
 assert.equal((await call('continue',{job_id:r.job_id})).action,'confirm');
 assert.equal((await call('collect',{job_id:r.job_id,op:'inspect'})).changed,0);
 const compat=await call('spawn',{op:'project',...params,selected_files:undefined,...write(0)});
 assert.equal(compat.bundle,bundle);
 const invalid=await call('run',{...params,approved_providers:['different'],operation_id:randomUUID()},true);
 assert.match(invalid.message,/approved_providers/);
 assert.ok(check.worker_message({job_id:r.job_id,delivery:'auto',message:'继续'}));
 assert.equal(check.worker_admin({area:'permissions',params:{op:'request'}}),false);
 for(const id of [r.job_id,compat.job_id])await post('cancel',{id});
});
