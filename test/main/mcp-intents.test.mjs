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
