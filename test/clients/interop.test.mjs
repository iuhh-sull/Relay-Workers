import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFileSync,spawnSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import Ajv from 'ajv';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {plugin,sandbox,desk,until} from '../demo/helpers.mjs';

const cli=path.join(plugin,'client.mjs');
const {version}=JSON.parse(fs.readFileSync(path.resolve('package.json'),'utf8'));
const docs=fs.existsSync(path.resolve(plugin,'../../clients/policy.example.json'))?
  path.resolve(plugin,'../../clients'):path.resolve('release/clients');
const sample=JSON.parse(fs.readFileSync(path.join(docs,'policy.example.json')));
assert.equal(sample.mode,'live');
const profile=JSON.parse(fs.readFileSync(path.join(plugin,'profiles.json'))).providers.xingchi;
const binding={provider:'xingchi',model:profile.model,
  destination:createHash('sha256').update(JSON.stringify(['codex',profile.baseURL,profile.secret,false])).digest('hex')};
const targetFlags=['--provider',binding.provider,'--model',binding.model];
const writers=['worker_spawn','worker_message','worker_cancel'];
const all=[...writers,'worker_status','worker_events','worker_wait','worker_result'];
const write=expected_version=>({operation_id:randomUUID(),expected_version});
const command=(ctx,args,input)=>spawnSync(process.execPath,[cli,...args],{
  env:ctx.env,cwd:ctx.root,input,encoding:'utf8',timeout:15000
});
function prepare(t) {
  const ctx=sandbox(t);
  ctx.policy=path.join(ctx.root,'本地策略 trusted.json');
  ctx.data=structuredClone(sample);
  ctx.data.mode='demo';
  for(const entry of Object.values(ctx.data.entries))Object.assign(entry,binding);
  ctx.save=()=>fs.writeFileSync(ctx.policy,JSON.stringify(ctx.data),{mode:0o600});
  ctx.save();
  return ctx;
}
function readConfig(ctx,name) {
  const out=command(ctx,['config',name,ctx.policy]);
  assert.equal(out.status,0,out.stderr);
  if(name.startsWith('codex')){
    const py='import json,tomllib,sys;print(json.dumps(tomllib.loads(sys.stdin.buffer.read().decode("utf-8"))))';
    const parsed=JSON.parse(execFileSync(process.platform==='win32'?'python':'python3',['-B','-c',py],{input:out.stdout,env:ctx.env}));
    const schema=JSON.parse(fs.readFileSync('src/config/codex-0.177.4.json'));
    const validate=new Ajv({strict:false,validateFormats:false}).compile({
      definitions:schema.definitions,...schema.properties.mcp_servers
    });
    assert.ok(validate(parsed.mcp_servers),JSON.stringify(validate.errors));
    const conf=parsed.mcp_servers['relay-restricted'];
    assert.deepEqual(conf.enabled_tools,ctx.data.entries[name].tools);
    assert.equal(conf.tool_timeout_sec,130);
    return conf;
  }
  const value=JSON.parse(out.stdout);
  switch(name) {
    case 'agy': {
      const conf=value.mcpServers['relay-restricted'];
      assert.deepEqual(conf.enabledTools,ctx.data.entries[name].tools);
      assert.equal(conf.timeoutSeconds,130);
      return conf;
    }
    case 'claude-code': {
      const conf=value.mcpServers['relay-restricted'];
      assert.equal(conf.type,'stdio');
      return conf;
    }
    case 'opencode': {
      const conf=value.mcp.servers['relay-restricted'];
      assert.equal(conf.type,'local');
      const [command,...args]=conf.command;
      return {command,args};
    }
    case 'deepseek': {
      const [row]=value[0].insert;
      assert.equal(row.name,'@deepseek-ai/dsh-mcp-client');
      assert.equal(row.config.transport,'stdio');
      assert.equal(row.config.serverName,'relay-restricted');
      assert.equal(row.config.toolCallTimeoutMs,130000);
      return row.config;
    }
    case 'api':return value;
    default:assert.fail('未知入口');
  }
}
async function launch(t,ctx,name) {
  const {command,args}=readConfig(ctx,name);
  assert.equal(command,process.execPath);
  assert.deepEqual(args,[cli,'serve',name,'demo',ctx.policy]);
  const transport=new StdioClientTransport({command,args,env:ctx.env,cwd:ctx.root,stderr:'ignore'});
  // Client self-identification is deliberately unrelated to the selected entry.
  const client=new Client({name:'another-client',version:'1.0'});
  await client.connect(transport);
  t.after(()=>client.close());
  assert.deepEqual(client.getServerVersion(),{name:'relay-restricted',version});
  const tools=async()=>(await client.listTools()).tools;
  const list=await tools();
  assert.deepEqual(list.map(x=>x.name),ctx.data.entries[name].tools);
  assert.ok(list.every(x=>x.inputSchema.additionalProperties===false));
  const call=async(tool,input,expected,allowPending=false)=>{
    const res=await client.callTool({name:tool,arguments:input});
    const body=JSON.parse(res.content[0].text);
    if(allowPending&&res.isError&&body.error?.code==='PENDING')return null;
    if(expected){
      assert.equal(res.isError,true,tool);
      assert.equal(body.error.code,expected,JSON.stringify(body));
    }else assert.ok(!res.isError,tool+' '+JSON.stringify(body));
    return body;
  };
  return {tools,call,close:()=>client.close()};
}

test('七个独立配置均可启动同一构建的本地 stdio，探测过程不启动任务',async t=>{
  const ctx=prepare(t);
  assert.deepEqual(Object.keys(sample.entries).sort(),
    ['codex','codex-cli','api','claude-code','opencode','deepseek','agy'].sort());
  for(const name of Object.keys(sample.entries)){
    const entry=await launch(t,ctx,name);
    await entry.call('worker_panel',{},'DENIED');
    await entry.call('local_project_board',{job_id:randomUUID()},'DENIED');
    await entry.call('worker_status',{job_id:randomUUID()},'DENIED');
    await entry.close();
  }
  assert.deepEqual(fs.readdirSync(path.join(ctx.root,'CodexWorkersV2-Demo')),['client-access.sqlite']);
  assert.equal(fs.existsSync(path.join(ctx.root,'CodexWorkersV2')),false);
});

test('Codex 派单、agy 获准接手及重连续读、API 追问和单独取消，操作只生效一次',async t=>{
  const ctx=prepare(t);
  const {entries}=ctx.data;
  entries.api.tools=all;
  entries.agy.tools.push('worker_result');
  ctx.save();
  const {post}=await desk(t,ctx);
  const a=await launch(t,ctx,'codex');
  const b=await launch(t,ctx,'agy');
  const init={task:'合计 5 和 7',...write(0)};
  const job=await a.call('worker_spawn',init);
  assert.equal(job.status,'awaiting_confirmation');
  assert.equal(job.requested_by,'codex@codex');
  assert.equal(job.created_by,job.requested_by);
  assert.equal(job.provider,'xingchi');
  assert.equal(job.model,'gpt-6.3-astra');
  assert.equal(job.mode,'demo');
  assert.equal(job.operation_id,init.operation_id);
  assert.equal(job.task_scope.workspace,'text');
  assert.deepEqual(job.task_scope.tools,[]);
  assert.equal(job.task_scope.network,'disabled');
  assert.equal('panel' in job,false);
  const target={job_id:job.job_id},id=job.job_id;
  assert.deepEqual(await a.call('worker_spawn',init),job);
  await a.call('worker_spawn',{...init,task:'另一项'},'OPERATION');
  await b.call('worker_status',target,'DENIED');
  await b.call('worker_spawn',init,'DENIED');
  entries.agy.jobs=[id];
  entries.api.jobs=[id];
  ctx.save();
  const one=await b.call('worker_events',{...target,after_event:0});
  assert.equal(one.requested_by,'agy@agy');
  assert.equal(one.created_by,job.created_by);
  assert.ok(one.events.length>0);
  assert.equal(one.last_event,job.event);
  await b.call('worker_wait',{...target,job_ids:[id,randomUUID()],seconds:1},'ARGUMENTS');
  await b.call('worker_wait_any',{job_ids:[id,randomUUID()],seconds:1},'DENIED');
  const timeout=await b.call('worker_wait',{...target,after_event:one.last_event,seconds:1});
  assert.equal(timeout.timed_out,true);
  assert.equal('also_ready' in timeout,false);
  const waiting=b.call('worker_wait',{...target,after_event:one.last_event,seconds:10});
  await post('confirm',{id,revision:1});
  assert.equal((await waiting).timed_out,false);
  await until(async()=>{
    const detail=await post('detail',{id});
    assert.ok(!detail.error,detail.status+' '+detail.error);
    return detail.status==='answered'
  });
  await b.close();
  const again=await launch(t,ctx,'agy');
  const two=await again.call('worker_events',{...target,after_event:one.last_event});
  assert.ok(two.events.length>0);
  assert.equal(two.events[0].event,one.last_event+1);
  assert.ok(two.events.every(x=>x.job_id===id));
  assert.ok(!JSON.stringify(two).includes('合计'));
  const answer=await again.call('worker_result',target);
  assert.match(answer.result.answer,/合计 12/);
  assert.deepEqual(Object.keys(answer.result).filter(k=>!['answer','partial','export_pending','verified_exit_zero'].includes(k)),[]);
  const c=await launch(t,ctx,'api');
  await c.call('worker_spawn',init,'OPERATION');
  const conflict=await c.call('worker_message',{...target,...write(0),message:'过期'},'VERSION');
  assert.ok(conflict.error.current_event>=1);
  assert.ok(conflict.error.status&&conflict.error.retry_hint);
  const missing=await c.call('worker_message',{...target,operation_id:randomUUID(),message:'既有任务'},'ARGUMENTS');
  assert.ok(missing.error.current_event>=1);
  assert.equal(missing.error.issues[0].path,'expected_version');
  const current=await c.call('worker_status',target);
  // Restricted clients do not inherit the trusted host's project board.
  for(const op of ['post','post_many','board']){
    await c.call('worker_message',{...target,...write(current.event),message:'sample',op},'ARGUMENTS');
  }
  const update={...target,...write(current.event),message:'再算 19 和 3'};
  const accepted=await c.call('worker_message',update);
  assert.equal(accepted.queued,true);
  assert.equal(accepted.delivered,false);
  const retry=command(ctx,['call','api','demo',ctx.policy,'worker_message'],JSON.stringify(update));
  assert.equal(retry.status,0,retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout),accepted);
  const progress=await post('detail',{id});
  assert.equal(progress.queue.length,1);
  assert.equal(progress.queue[0].id,accepted.message_id);
  await post('draft',{id,text:update.message,messageId:accepted.message_id,...write(progress.event)});
  await until(async()=>(await post('detail',{id})).reply===2);
  assert.match((await c.call('worker_result',target)).result.answer,/合计 22/);
  await post('close',{id});
  const closed=await until(async()=>{const r=await c.call('worker_status',target);return r.status==='completed'&&r});
  const nextInput={...target,...write(closed.event),message:'续作 23'};
  const next=await c.call('worker_message',nextInput);
  assert.notEqual(next.job_id,id);
  assert.equal(next.created_by,'api@api');
  assert.equal(next.status,'awaiting_confirmation');
  assert.deepEqual(await c.call('worker_message',nextInput),next);
  await again.call('worker_status',{job_id:next.job_id},'DENIED');
  const cancel={job_id:next.job_id,...write(next.event)};
  const cancelled=await c.call('worker_cancel',cancel);
  assert.equal(cancelled.status,'cancelled');
  assert.deepEqual(await c.call('worker_cancel',cancel),cancelled);
  assert.equal((await a.call('worker_status',target)).status,'completed');
  assert.equal((await post('list')).jobs.length,2);
  assert.equal(fs.existsSync(path.join(ctx.root,'CodexWorkersV2')),false);
});

test('任务范围、输入字段、模式绑定、撤回授权和清单变化立即复核',async t=>{
  const ctx=prepare(t),{entries}=ctx.data;
  const {post}=await desk(t,ctx);
  const a=await launch(t,ctx,'codex');
  const init={task:'文本',...write(0)};
  for(const bad of [{provider:'other'},{tools:['filesystem']},{open_window:true},{expected_version:8},
    {operation_id:'x'},{operation_id:undefined},{task:'  '},{workspace:'isolated-copy'},{actor:'a'}]){
    await a.call('worker_spawn',{...init,...bad},'ARGUMENTS');
  }
  assert.equal((await post('list')).jobs.length,0);
  const fileJob=await post('new',{task:'隔离测试',provider:'xingchi',role:'general',access:'exec'});
  entries.codex.jobs=[fileJob.id];
  ctx.save();
  await a.call('worker_result',{job_id:fileJob.id},'DENIED');
  const job=await a.call('worker_spawn',init);
  const target={job_id:job.job_id};
  const future=await a.call('worker_events',{...target,after_event:job.event+1},'CURSOR');
  assert.equal(future.error.current_event,job.event);
  assert.equal(future.error.status,job.status);
  const blocked=await a.call('worker_events',{job_id:fileJob.id,after_event:999},'DENIED');
  assert.equal(blocked.error.current_event,undefined);
  const during=a.call('worker_wait',{...target,after_event:job.event,seconds:2},'DENIED');
  await delay(200);
  entries.codex.blocked_jobs=[job.job_id];
  ctx.save();
  await during;
  await a.call('worker_status',target,'DENIED');
  await a.call('worker_spawn',init,'DENIED');
  entries.codex.tools=['worker_status'];
  ctx.save();
  assert.deepEqual((await a.tools()).map(v=>v.name),['worker_status']);
  await a.call('worker_spawn',init,'DENIED');
  ctx.data.mode='live';
  ctx.save();
  assert.deepEqual(await a.tools(),[]);
  await a.call('worker_status',target,'MODE');
  assert.equal(fs.existsSync(path.join(ctx.root,'CodexWorkersV2')),false);
  const out=command(ctx,['call','codex','demo',ctx.policy,'worker_status'],JSON.stringify(target));
  assert.notEqual(out.status,0);
  assert.match(out.stderr,/MODE/);
  assert.equal(out.stderr.includes(ctx.policy),false);
  await post('cancel',{id:target.job_id});
  await post('cancel',{id:fileJob.id});
});

test('Node API 支持中止等待，关闭后即停止使用，现场不记录任务正文',async t=>{
  const ctx=prepare(t);
  const {post}=await desk(t,ctx);
  const previous=process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA=ctx.root;
  t.after(()=>{if(previous===undefined)delete process.env.LOCALAPPDATA;else process.env.LOCALAPPDATA=previous});
  const {openRelayClient}=await import(pathToFileURL(cli));
  const opts={entry:'codex',mode:'demo',policy:ctx.policy};
  const a=openRelayClient(opts);
  t.after(()=>a.close());
  const init={task:'独立合成消息唯一标识',...write(0)};
  const job=await a.call('worker_spawn',init);
  const target={job_id:job.job_id};
  await assert.rejects(a.call('worker_wait',{...target,after_event:job.event},{signal:AbortSignal.timeout(180)}),{code:'ABORTED'});
  const r=await a.call('worker_status',target);
  assert.equal(r.status,'awaiting_confirmation');
  await a.close();
  await assert.rejects(a.call('worker_status',target),{code:'CLOSED'});
  const db=fs.readFileSync(path.join(ctx.root,'CodexWorkersV2-Demo','client-access.sqlite'));
  assert.ok(!db.includes(init.task));
  assert.ok(!db.includes(init.operation_id));
  await post('cancel',{id:job.job_id});
});

test('无效授权配置无法启动，配置示例默认无外部写权限',async t=>{
  const ctx=prepare(t);
  for(const [name,entry] of Object.entries(sample.entries)){
    if(name!=='codex')assert.ok(!entry.tools.some(x=>writers.includes(x)));
    assert.deepEqual(entry.jobs,[]);
  }
  const invalid=(entry='api',file=ctx.policy)=>{
    const out=command(ctx,['config',entry,file]);
    assert.notEqual(out.status,0);
    assert.match(out.stderr,/POLICY/);
    assert.equal(out.stdout,'');
  };
  invalid('missing');
  invalid('api',path.basename(ctx.policy));
  for(const patch of [{tools:['worker_panel']},{tools:['worker_result','worker_result']},
    {adapter:'unknown'},{jobs:['not-a-uuid']},{allow_all:true}]){
    ctx.data.entries.api={...sample.entries.api,...patch};
    ctx.save();
    invalid();
  }
  if(process.platform!=='win32'){
    ctx.data=structuredClone(sample);
  ctx.data.mode='demo';
  for(const entry of Object.values(ctx.data.entries))Object.assign(entry,binding);
    ctx.save();
    fs.chmodSync(ctx.policy,0o660);
    invalid();
  }
});

const pinnedCLI=path.resolve('development/tools/cli-rehearsal/usr/local/bin/codex');
test('官方 Linux CLI 0.177.4 读取生成的 TOML 片段，不启动推理或使用用户配置',
  {skip:process.platform!=='linux'||!fs.existsSync(pinnedCLI)},async t=>{
  const ctx=prepare(t);
  const temp=path.join(ctx.root,'temporary');
  fs.mkdirSync(temp);
  const isolated={cwd:ctx.root,timeout:12000,encoding:'utf8',env:{...ctx.env,CODEX_HOME:ctx.root,TMPDIR:temp,
    HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'}};
  assert.match(execFileSync(pinnedCLI,['--version'],isolated),/0\.177\.4/);
  for(const name of ['codex','codex-cli']) {
    const out=command(ctx,['config',name,ctx.policy]);
    assert.equal(out.status,0,out.stderr);
    fs.writeFileSync(path.join(ctx.root,'config.toml'),out.stdout);
    const info=JSON.parse(execFileSync(pinnedCLI,['mcp','get','relay-restricted','--json'],isolated));
    assert.equal(info.enabled,true);
    assert.equal(info.transport.type,'stdio');
    assert.equal(info.transport.command,process.execPath);
    assert.deepEqual(info.transport.args,[cli,'serve',name,'demo',ctx.policy]);
    assert.deepEqual(info.enabled_tools,ctx.data.entries[name].tools);
    assert.equal(info.tool_timeout_sec,130);
  }
  assert.equal(fs.existsSync(path.join(ctx.root,'CodexWorkersV2-Demo')),false);
  assert.equal(fs.existsSync(path.join(ctx.root,'CodexWorkersV2')),false);
});

test('两个进程同时提交同一编号只产生一个任务，重连同号恢复，其他入口不能认领',async t=>{
  const ctx=prepare(t);
  const {post}=await desk(t,ctx);
  ctx.data.entries['codex-cli'].tools=all;
  ctx.save();
  const [a,b]=await Promise.all([launch(t,ctx,'codex'),launch(t,ctx,'codex')]);
  const request={task:'相同请求 12 和 34',...write(0)};
  const invoke=client=>client.call('worker_spawn',request,undefined,true);
  const replies=await Promise.all([invoke(a),invoke(b)]);
  const job=replies.find(Boolean);
  assert.ok(job);
  assert.ok(replies.every(r=>!r||r.job_id===job.job_id));
  await Promise.all([a.close(),b.close()]);
  const resumed=await launch(t,ctx,'codex');
  assert.deepEqual(await resumed.call('worker_spawn',request),job);
  const other=await launch(t,ctx,'codex-cli');
  await other.call('worker_spawn',request,'OPERATION');
  await other.call('worker_status',{job_id:job.job_id},'DENIED');
  assert.equal((await post('list')).jobs.length,1);
  await post('cancel',{id:job.job_id});
});

test('本地服务缺失后可显式重试，重建服务连接时维持原策略及任务库',async t=>{
  const ctx=prepare(t);
  const {post}=await desk(t,ctx);
  const local=path.join(ctx.root,'可恢复的插件');
  fs.mkdirSync(local);
  const copy=path.join(local,'client.mjs');
  fs.copyFileSync(cli,copy);
  const hash=path=>createHash('sha256').update(fs.readFileSync(path)).digest('hex');
  assert.equal(hash(copy),hash(cli));
  const original=process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA=ctx.root;
  t.after(()=>{if(original===undefined)delete process.env.LOCALAPPDATA;else process.env.LOCALAPPDATA=original});
  const {openRelayClient}=await import(pathToFileURL(copy));
  fs.writeFileSync(path.join(local,'demo.mjs'),'process.exitCode=1');
  const client=openRelayClient({entry:'codex',mode:'demo',policy:ctx.policy});
  t.after(()=>client.close());
  process.env.LOCALAPPDATA=path.join(ctx.root,'另一目录');
  const request={task:'尝试重连',...write(0)};
  await assert.rejects(client.call('worker_spawn',request),{code:'UNAVAILABLE'});
  for(const name of ['demo.mjs','profiles.json'])fs.copyFileSync(path.join(plugin,name),path.join(local,name));
  assert.equal((await post('list')).jobs.length,0);
  const ready=await client.call('worker_spawn',request);
  assert.equal(ready.status,'awaiting_confirmation');
  assert.equal((await post('list')).jobs.length,1);
  assert.equal(fs.existsSync(process.env.LOCALAPPDATA),false);
  await post('cancel',{id:ready.job_id});
});

function owner(ctx,argv,expected){
  const reply=command(ctx,argv);
  if (expected) {
    assert.notEqual(reply.status,0);
    assert.match(reply.stderr,new RegExp('"code":"'+expected+'"'));
    return;
  }
  assert.equal(reply.status,0,reply.stderr);
  return JSON.parse(reply.stdout);
}

test('本人预览不写配置，指定任务的权限互相独立，撤销即时生效且不删除原任务',async t=>{
  const ctx=prepare(t);
  const original=fs.readFileSync(ctx.policy);
  const homeFile=path.join(ctx.root,'.mcp.json');
  fs.writeFileSync(homeFile,'原样保留\n');
  const pending=owner(ctx,['prepare','agi','--job',randomUUID()],'ARGUMENTS');
  assert.equal(pending,undefined);
  const {post}=await desk(t,ctx);
  const {id}=await post('new',{task:'测试 14 12',role:'general',provider:'xingchi',access:'text'});
  const preview=owner(ctx,['prepare','agy','--job',id]);
  assert.equal(preview.mode,'demo');
  assert.equal(preview.preview,true);
  assert.deepEqual(preview.tools,['worker_status','worker_wait','worker_events']);
  assert.equal(fs.existsSync(path.join(ctx.root,'CodexWorkersV2-Demo','client-links')),false);
  assert.deepEqual(owner(ctx,['links']),[]);
  const target={job_id:id};
  const from=['prepare','agy','--job',id];
  const observer=owner(ctx,[...from,'--confirm']);
  const reader=owner(ctx,[...from,'--access','read','--confirm']);
  assert.notEqual(observer.link_id,reader.link_id);
  assert.equal(observer.matches_current,true);
  assert.equal(reader.matches_current,true);
  assert.equal(observer.verified.provider,'xingchi');
  assert.equal(reader.mode,'demo');
  assert.deepEqual(JSON.parse(fs.readFileSync(observer.config)).mcpServers['relay-restricted'].enabledTools,
    preview.tools);
  const principal={...ctx,policy:observer.policy,data:JSON.parse(fs.readFileSync(observer.policy))};
  const active=await launch(t,principal,'agy');
  const status=await active.call('worker_status',target);
  assert.equal(status.job_id,id);
  assert.equal(status.link_id,observer.link_id);
  await active.call('worker_result',target,'DENIED');
  await active.call('worker_status',{job_id:randomUUID()},'DENIED');
  const revoke=['revoke',observer.link_id];
  assert.equal(owner(ctx,revoke).preview,true);
  assert.equal((await active.call('worker_status',target)).job_id,id);
  fs.appendFileSync(observer.config,' ');
  assert.equal(owner(ctx,revoke).matches_current,false);
  assert.equal(owner(ctx,[...revoke,'--confirm']).revoked,true);
  assert.equal(owner(ctx,[...revoke,'--confirm']).revoked,true);
  await active.call('worker_status',target,'DENIED');
  assert.deepEqual(await active.tools(),[]);
  const other=await launch(t,{...ctx,policy:reader.policy,data:JSON.parse(fs.readFileSync(reader.policy))},'agy');
  assert.equal((await other.call('worker_result',target)).result,null);
  await other.call('worker_cancel',{...target,...write(1)},'DENIED');
  assert.equal((await post('detail',{id})).status,'awaiting_confirmation');
  assert.equal(owner(ctx,['links']).length,2);
  assert.deepEqual(owner(ctx,['links','--mode','live']),[]);
  assert.equal(fs.existsSync(path.join(ctx.root,'CodexWorkersV2')),false);
  assert.deepEqual(fs.readFileSync(ctx.policy),original);
  assert.equal(fs.readFileSync(homeFile,'utf8'),'原样保留\n');
  await post('cancel',{id});
});

test('新建和接手分别核对，拒绝文件任务、无效编号、越界模式和重复派发',async t=>{
  const ctx=prepare(t),{post}=await desk(t,ctx);
  const {id}=await post('new',{task:'文件任务',provider:'xingchi',role:'general',access:'exec'});
  for (const args of [[],['--mode','LIVE'],['--access','unknown'],['--job','abcd'],
    ['--access','dispatch','--job',id],['--job',id,'--job',id],['--job',id,'--extra']]){
    owner(ctx,['prepare','api',...args,'--confirm'],'ARGUMENTS');
  }
  owner(ctx,['prepare','api','--job',id,'--access','manage','--confirm'],'DENIED');
  owner(ctx,['prepare','api','--job',randomUUID(),'--confirm'],'JOB');
  assert.deepEqual(owner(ctx,['links']),[]);
  const claim=['prepare','api','--access','dispatch',...targetFlags,'--confirm'];
  const first=owner(ctx,claim), second=owner(ctx,claim);
  const request={task:'新建官方示例 11 和 23',...write(0)};
  const invoke=(item,name,args,expected)=>{
    const result=command(ctx,['call','api','demo',item.policy,name],JSON.stringify(args));
    if(expected){
      assert.notEqual(result.status,0);
      assert.ok(result.stderr.includes(expected),result.stderr);
      return;
    }
    assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout);
  };
  const job=invoke(first,'worker_spawn',request);
  assert.equal(job.status,'awaiting_confirmation');
  invoke(second,'worker_spawn',request,'OPERATION');
  invoke(second,'worker_status',{job_id:job.job_id},'DENIED');
  assert.equal(invoke(first,'worker_spawn',request).job_id,job.job_id);
  const shared=owner(ctx,['prepare','api','--job',job.job_id,'--access','reply','--confirm']);
  const update=invoke(shared,'worker_message',{job_id:job.job_id,message:'附加 3',...write(job.event)});
  assert.ok(update.event>job.event);
  invoke(shared,'worker_cancel',{job_id:job.job_id,...write(update.event)},'DENIED');
  const manage=owner(ctx,['prepare','api','--job',job.job_id,'--access','manage','--confirm']);
  const cancelled=invoke(manage,'worker_cancel',{job_id:job.job_id,...write(update.event)});
  assert.equal(cancelled.status,'cancelled');
  assert.equal((await post('list')).jobs.length,2);
  assert.equal(fs.existsSync(path.join(ctx.root,'CodexWorkersV2')),false);
  await post('cancel',{id});
});

const statusTools=['worker_status','worker_wait','worker_events'];
const inspectionTools=[...statusTools,'worker_usage','worker_diagnostics'];

test('分发 Skill 覆盖完整 MCP 注册，受限工具是其子集，工作台专用动作不注册',async t=>{
  const ctx=prepare(t);
  const scope=fs.readFileSync(path.join(plugin,'skills/relay-workers/SKILL.md'),'utf8');
  const mentioned=text=>[...new Set(text.match(/\b(?:worker|assistant)_[a-z_]+\b/g)??[])]
    .filter(key=>key!=='assistant_id').sort();
  const exposed=[...new Set([...all,...inspectionTools])].sort();
  assert.deepEqual(mentioned(fs.readFileSync(path.join(docs,'README.md'),'utf8')),exposed);
  for(const file of ['demo.mjs','server.mjs']){
    const client=new Client({name:'offline-contract',version:'1.0'});
    const transport=new StdioClientTransport({command:process.execPath,args:[path.join(plugin,file)],
      env:{...ctx.env,RELAY_MCP_PROFILE:'full'},cwd:ctx.root,stderr:'ignore'});
    try{
      await client.connect(transport);
      const {tools}=await client.listTools();
      assert.deepEqual(mentioned(scope.split('## 完整模式兼容').at(-1)),tools.map(row=>row.name).sort(),file);
      assert.ok(tools.every(row=>!row.name.startsWith('local_')));
      const enqueue=tools.find(row=>row.name==='worker_enqueue').inputSchema.properties;
      assert.equal(enqueue.depends_on.type,'array');
      assert.deepEqual(enqueue.requirement.enum.slice().sort(),['accepted','verified']);
      for(const condition of enqueue.requirement.enum)assert.ok(scope.includes('requirement='+condition));
      for(const name of exposed){
        const entry=tools.find(t=>t.name===name);
        assert.ok(entry,name);
        if(['worker_usage','worker_diagnostics'].includes(name)){
          assert.deepEqual(Object.keys(entry.inputSchema.properties),['job_id']);
          assert.deepEqual(entry.inputSchema.required,['job_id']);
        }
      }
    }finally{await client.close()}
  }
  for(const phrase of ['独立审查','本人验收','核对同站恢复','本人核对接力','比较方案','message.accepted']){
    assert.ok(scope.includes(phrase),phrase);
  }
});

test('原有预设保持相同工具，新增只读诊断与所有写权限、答复正文和本机确认分离',async t=>{
  const ctx=prepare(t), {post}=await desk(t,ctx);
  const {id}=await post('new',{task:'测试只读操作',role:'general',provider:'xingchi',access:'text'});
  const original={
    status:statusTools,
    read:[...statusTools,'worker_result'],
    reply:[...statusTools,'worker_result','worker_message'],
    manage:[...statusTools,'worker_result','worker_message','worker_cancel'],
    dispatch:[...statusTools,'worker_result','worker_message','worker_cancel','worker_spawn']
  };
  for(const [access,tools] of Object.entries(original)){
    const args=['prepare','api','--access',access,...(access==='dispatch'?targetFlags:['--job',id])];
    assert.deepEqual(owner(ctx,args).tools,tools);
  }
  const probe=['prepare','api','--access','inspect'];
  owner(ctx,probe,'ARGUMENTS');
  assert.deepEqual(owner(ctx,[...probe,'--job',id]).tools,inspectionTools);
  assert.deepEqual(owner(ctx,['links']),[]);
  // A malformed v1 policy cannot turn into an effective grant on update.
  for(const name of ['worker_usage','worker_diagnostics']){
    ctx.data.entries.api.tools=[name];
    ctx.save();
    owner(ctx,['config','api',ctx.policy],'POLICY');
  }
  const entry={adapter:'api',tools:inspectionTools,jobs:[id],...binding,inspect:true};
  ctx.data={version:3,mode:'demo',entries:{api:entry}};
  for(const update of [{jobs:[]},...['worker_result',...writers,'worker_queue','worker_control','local_acceptance']
    .map(name=>({tools:[...inspectionTools,name]}))]){
    ctx.data.entries.api={...entry,...update};
    ctx.save();
    owner(ctx,['config','api',ctx.policy],'POLICY');
  }
  assert.equal(fs.existsSync(path.join(ctx.root,'CodexWorkersV2-Demo','client-links')),false);
  await post('cancel',{id});
});

test('指定任务的检查授权只回传任务计数，禁止其他任务、工作台操作、外发与原策略升级',async t=>{
  const ctx=prepare(t), {post}=await desk(t,ctx);
  const create=task=>post('new',{task,provider:'xingchi',role:'general',access:'text'});
  const privateText='测试任务不应出现在检查结果';
  const {id}=await create(privateText+' 12 17');
  const second=await create('另一任务 30');
  const fileJob=await post('new',{task:'文件测试',provider:'xingchi',role:'general',access:'read',
    files:[{file:'sample.csv',data:Buffer.from('1,2,3').toString('base64')}]});
  const grant=['prepare','agy','--access','inspect','--job'];
  owner(ctx,[...grant,fileJob.id,'--confirm'],'DENIED');
  const view=owner(ctx,[...grant,id,'--confirm']);
  const data=JSON.parse(fs.readFileSync(view.policy));
  assert.equal(data.version,3);
  assert.equal(data.entries.agy.inspect,true);
  assert.deepEqual(view.tools,inspectionTools);
  assert.deepEqual(data.entries.agy.tools,inspectionTools);
  const reader=await launch(t,{...ctx,policy:view.policy,data},'agy');
  const job={job_id:id};
  for(const tool of ['worker_usage','worker_diagnostics']){
    await reader.call(tool,{job_id:second.id},'DENIED');
    await reader.call(tool,{...job,op:'list'},'ARGUMENTS');
    await reader.call(tool,{...job,action:'confirm'},'ARGUMENTS');
  }
  for(const tool of [...writers,'worker_result','worker_list','worker_panel','worker_retry','worker_control',
    'worker_permissions','worker_memory','worker_handoff','worker_queue','worker_review','worker_verify',
    'local_peer_review','local_acceptance','local_transfer','local_compare','local_rebuild_receipt','confirm']){
    await reader.call(tool,job,'DENIED');
  }
  const initial=await reader.call('worker_usage',job);
  assert.equal(initial.status,'awaiting_confirmation');
  assert.equal(initial.local.logical_turns,0);
  assert.equal(initial.tokens.total,null);
  await post('confirm',{id,revision:1});
  await until(async()=>(await post('detail',{id})).status==='answered');
  const current=await reader.call('worker_usage',job);
  assert.equal(current.job_id,id);
  assert.equal(current.link_id,view.link_id);
  assert.equal(current.local.logical_turns,1);
  assert.deepEqual(Object.keys(current.tokens).sort(),
    ['budget','cached','input','output','remaining_budget','total']);
  assert.ok(Object.values(current.local).every(n=>Number.isSafeInteger(n)||n===null));
  const diag=await reader.call('worker_diagnostics',job);
  assert.equal(diag.status,'answered');
  assert.deepEqual(Object.keys(diag.diagnostics).sort(),
    ['awaiting_input','paused','queue_length','queue_wait_ms','retry']);
  assert.equal(diag.diagnostics.queue_length,0);
  assert.equal(diag.diagnostics.paused,false);
  for(const response of [initial,current,diag]){
    for(const field of ['channel','billing','rolling','wait_reasons','provider_slots','provider_budget',
      'resources','recent_attempts','capabilities','usage','answer_preview','config_snapshot','result','panel',
      'permission_notice','retry','error','command','activity','previous_result','handoff','from']){
      assert.equal(field in response,false,field);
    }
    const text=JSON.stringify(response);
    for(const forbidden of [privateText,'合计 29',second.id,fileJob.id,ctx.root])assert.ok(!text.includes(forbidden));
  }
  owner(ctx,['revoke',view.link_id,'--confirm']);
  await reader.call('worker_usage',job,'DENIED');
  await reader.call('worker_diagnostics',job,'DENIED');
  const v1=await launch(t,ctx,'codex');
  const request={task:'独立任务',...write(0)};
  const owned=await v1.call('worker_spawn',request);
  const own={job_id:owned.job_id};
  await v1.call('worker_usage',own,'DENIED');
  ctx.data={version:3,mode:'demo',entries:{codex:{...binding,inspect:true,adapter:'codex',tools:inspectionTools,jobs:[id]}}};
  ctx.save();
  assert.deepEqual(await v1.tools(),[]);
  await v1.call('worker_usage',job,'DENIED');
  const v2=await launch(t,ctx,'codex');
  await v2.call('worker_usage',own,'DENIED');
  assert.equal((await v2.call('worker_usage',job)).job_id,id);
  assert.equal((await post('list')).jobs.length,4);
  for(const target of [id,second.id,fileJob.id,owned.job_id])await post('cancel',{id:target});
});
