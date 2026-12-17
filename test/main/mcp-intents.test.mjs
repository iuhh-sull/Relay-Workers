import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import Ajv from 'ajv';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {sandbox,desk} from '../demo/helpers.mjs';

const write=expected_version=>({expected_version,operation_id:randomUUID()});
const job={provider:'xingchi',approved_providers:['xingchi'],task:'公开纯文字计算',classification:'public'};
async function setup(t,full=false){
 const ctx=sandbox(t);
 fs.mkdirSync(path.join(ctx.root,'CodexWorkersV2'));
 fs.copyFileSync('test/fixtures/profiles.json',path.join(ctx.root,'CodexWorkersV2/profiles.json'));
 const {server,post}=await desk(t,ctx,false);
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
 return {tools,check,call,post};
}

test('默认九个意图在同一 MCP 会话执行真实派单、续作、进度通知、诊断、核验、取消和防重',async t=>{
 const {tools,check,call,post}=await setup(t);
 assert.deepEqual(tools.map(v=>v.name),['worker_discover','worker_spawn','worker_wait','worker_inspect','worker_message',
  'worker_control','worker_panel','worker_admin','worker_memory']);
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

test('full 兼容模式暴露 35 项，四个判别工具声明各分支字段与必填约束',async t=>{
 const {tools,check}=await setup(t,true);
 assert.equal(tools.length,35);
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

test('worker_control sync 只向自动授权的项目添加新文件，回执幂等且不返回路径',async t=>{
 const {call,post}=await setup(t)
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'project-sync-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 const old='initial-file.txt',added='local-only-name.txt'
 fs.writeFileSync(path.join(folder,old),'original')
 const {destination}=(await call('discover')).providers.find(p=>p.id===job.provider)
 const grant=mode=>post('action',{action:'local_workspace',op:'save',folder,bundle:'sync-'+mode,
  task:job.task,provider:job.provider,destination,mode,access:'write',...write(0)})
 const auto=await grant('auto'),confirm=await grant('confirm')
 const unbound=await call('spawn',{op:'project',task:job.task,provider:job.provider,folder,bundle:'not-bound',...write(0)})
 const detail=task=>post('detail',{id:task.job_id})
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
 const request=sync(before),receipt=await call('control',request)
 assert.equal(receipt.ok,true)
 assert.equal(receipt.job_id,auto.job_id)
 assert.equal(receipt.operation_id,request.operation_id)
 assert.equal(receipt.state,'done')
 assert.equal(receipt.added,1)
 assert.equal(typeof receipt.conflicts,'number')
 privateNames(receipt)
 const after=await detail(auto)
 assert.deepEqual(after.inputs.map(x=>x.file).sort(),[old,added].sort())
 assert.deepEqual(after.inputs.find(x=>x.file===old),before.inputs[0])
 assert.ok(after.revision>before.revision)
 assert.deepEqual(await call('control',request),receipt)
 assert.equal((await detail(auto)).event,after.event)
 const status=await call('control',{op:'status',job_id:auto.job_id})
 assert.equal(status.workspace_sync.operation,receipt.operation)
 assert.equal(status.workspace_sync.added,1)
 privateNames(status.workspace_sync)
})

test('项目一次全开授权，复用时自动执行和搜索，单次可收紧且不扩大旧授权',async t=>{
 const {call,post}=await setup(t)
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'project-all-'))
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
 fs.writeFileSync(path.join(folder,'main.py'),'print(42)')
 const project={op:'project',task:'check project',bundle:'all'}
 const pending=await call('spawn',{...project,folder,provider:job.provider,...write(0)})
 const d=await post('detail',{id:pending.job_id})
 assert.equal(d.project_proposal.public_search,true)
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
 const off=await call('spawn',{...project,public_search:false,...write(0)})
 assert.equal(off.task_scope.network,'disabled')
 await post('action',{...grant,bundle:'old',...write(0)})
 await call('spawn',{...project,bundle:'old',public_search:true,...write(0)},true)
 const old=await call('spawn',{...project,bundle:'old',...write(0)})
 assert.equal(old.task_scope.network,'disabled')
})
