import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn,spawnSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {desk,plugin,sandbox,until} from '../demo/helpers.mjs';

const cli=path.join(plugin,'client.mjs');
const task=()=>({task:'计算 7 加 9',operation_id:randomUUID(),expected_version:0});
const options=(id,model=id+'-model')=>['prepare','api','--mode','live','--access','dispatch','--provider',id,'--model',model];
const mock=id=>({baseURL:'https://'+id+'.invalid/v1',secret:'WORKER_'+id.toUpperCase()+'_KEY',model:id+'-model'});
function fixture(t,providers={}){
  const ctx=sandbox(t);
  const state=path.join(ctx.root,'CodexWorkersV2');
  fs.mkdirSync(state,{mode:0o700});
  const write=()=>fs.writeFileSync(path.join(state,'profiles.json'),JSON.stringify({providers,roles:{general:'仅按指定范围执行'}}));
  write();
  const owner=(args,expected,input)=>{
    const proc=spawnSync(process.execPath,[cli,...args],{cwd:ctx.root,env:ctx.env,input:input&&JSON.stringify(input),encoding:'utf8',timeout:15000});
    if(expected){
      assert.notEqual(proc.status,0);
      const {error}=JSON.parse(proc.stderr);
      assert.equal(error.code,expected,JSON.stringify(error));
      return error;
    }
    assert.equal(proc.status,0,proc.stderr);
    return JSON.parse(proc.stdout);
  };
  const call=(grant,tool,args,error)=>owner(['call','api','live',grant.policy,tool],error,args);
  return {...ctx,state,owner,call,write};
}

test('任意两站绑定到各自待确认任务，拒绝跨站、跨模型、改址、越权与撤销后重试',async t=>{
  const providers={elm:mock('elm'),fir:mock('fir'),automatic:{...mock('automatic'),backend:'sdk'}};
  const ctx=fixture(t,providers);
  const {owner,call}=ctx;
  const {post}=await desk(t,ctx,false);
  for(const id of ['unknown','automatic'])owner(options(id),'TARGET');
  owner(options('elm','fir-model'),'TARGET');
  owner(['prepare','api','--mode','live','--access','dispatch'],'ARGUMENTS');
  owner([...options('elm'),'--provider','fir'],'ARGUMENTS');
  assert.equal(fs.existsSync(path.join(ctx.state,'client-links')),false);
  const jobs={};
  for(const id of ['elm','fir']){
    const preview=owner(options(id));
    assert.equal(preview.preview,true);
    assert.equal(preview.provider,id);
    assert.equal(preview.model,id+'-model');
    const grant=owner([...options(id),'--confirm']);
    assert.equal(grant.destination,preview.destination);
    assert.match(grant.destination,/^[a-f0-9]{64}$/);
    assert.equal(grant.matches_current,true);
    const request=task();
    for(const extra of [{provider:'fir'},{model:'elm-model'},{tools:['shell']},{network:'public'},
        {destination:grant.destination},{approved_providers:['elm','fir']},{open_window:true}]){
      const error=call(grant,'worker_spawn',{...request,...extra},'ARGUMENTS');
      assert.ok(error.issues.some(i=>i.code==='unrecognized_keys'));
      assert.ok(!JSON.stringify(error).includes(request.task));
    }
    const job=call(grant,'worker_spawn',request);
    assert.equal(job.status,'awaiting_confirmation');
    assert.equal(job.provider,id);
    assert.equal(job.model,id+'-model');
    assert.deepEqual(job.task_scope.approved_providers,[id]);
    assert.deepEqual(job.task_scope.tools,[]);
    assert.equal(job.task_scope.network,'disabled');
    assert.equal(job.task_scope.fallback,false);
    assert.equal(job.task_scope.workspace,'text');
    assert.deepEqual(call(grant,'worker_spawn',request),job);
    jobs[id]={grant,job,request};
  }
  const {elm,fir}=jobs;
  const target={job_id:elm.job.job_id};
  for(const name of ['worker_status','worker_result'])call(fir.grant,name,target,'DENIED');
  for(const name of ['worker_message','worker_cancel'])call(fir.grant,name,{...target,operation_id:randomUUID(),
    expected_version:elm.job.event,...(name==='worker_message'?{message:'临时更新'}:{})},'DENIED');
  const share=['prepare','api','--mode','live','--job',target.job_id,'--access','inspect'];
  owner([...share,'--model','fir-model'],'ARGUMENTS');
  const shared=owner([...share,'--confirm']);
  assert.equal(shared.provider,'elm');
  assert.equal(shared.model,'elm-model');
  assert.equal(shared.destination,elm.grant.destination);
  for(const name of ['worker_status','worker_usage','worker_diagnostics']){
    const status=call(shared,name,target);
    assert.equal(status.event,elm.job.event);
    assert.equal(status.job_id,target.job_id);
    assert.equal(status.provider,'elm');
  }
  const data=JSON.parse(fs.readFileSync(shared.policy));
  const stored=data.entries.api;
  for(const change of [{provider:'fir'},{model:'fir-model'},{destination:fir.grant.destination}]){
    const policy=path.join(ctx.root,'mismatch.json');
    fs.writeFileSync(policy,JSON.stringify({version:3,mode:'live',entries:{api:{...stored,...change}}}),{mode:0o600});
    for(const name of ['worker_status','worker_diagnostics'])call({policy},name,target,'DENIED');
  }
  providers.elm.baseURL='https://new-elm.invalid/v1';
  ctx.write();
  call(elm.grant,'worker_spawn',task(),'TARGET');
  owner(['revoke',elm.grant.link_id,'--mode','live','--confirm']);
  call(elm.grant,'worker_spawn',elm.request,'DENIED');
  call(elm.grant,'worker_status',target,'DENIED');
  const list=(await post('list')).jobs;
  assert.equal(list.length,2);
  for(const {id,status} of list){
    assert.equal(status,'awaiting_confirmation');
    await post('cancel',{id});
  }
});

test('空站点给出登记提示，旧授权可撤销但不能转为任意站点授权',t=>{
  const {state,owner}=fixture(t);
  assert.match(owner(options('elm'),'TARGET').message,/站点与限额/);
  const link_id=randomUUID();
  const folder=path.join(state,'client-links',link_id);
  fs.mkdirSync(folder,{recursive:true,mode:0o700});
  const policy=path.join(folder,'policy.json');
  fs.writeFileSync(policy,JSON.stringify({version:1,mode:'live',link_id,entries:{api:{adapter:'api',jobs:[],tools:['worker_spawn']}}}),{mode:0o600});
  owner(['config','api',policy],'REAUTHORIZE');
  assert.equal(owner(['links','--mode','live'])[0].needs_reauthorization,true);
  assert.equal(owner(['revoke',link_id,'--mode','live','--confirm']).revoked,true);
});

test('正式客户端拒绝旧模式命令和策略，不启动正式服务', {skip:fs.existsSync(path.join(plugin,'demo.mjs'))},t=>{
  const {state,owner,root}=fixture(t,{elm:mock('elm')});
  const legacy=options('elm').map(v=>v==='live'?'demo':v);
  owner(legacy,'MODE');
  owner(['prepare','api','--access','dispatch','--confirm'],'ARGUMENTS');
  const file=path.join(root,'old-mode.json');
  fs.writeFileSync(file,JSON.stringify({version:1,mode:'demo',entries:{api:{adapter:'api',tools:['worker_spawn']}}}),{mode:0o600});
  owner(['config','api',file],'MODE');
  owner(['call','api','demo',file,'worker_spawn'],'MODE',task());
  assert.deepEqual(fs.readdirSync(state),['profiles.json']);
  assert.ok(!fs.existsSync(path.join(root,'CodexWorkersV2-Demo')));
});

test('真实等待跨越原 60 秒上限，正常返回超时状态且不取消任务',
  {skip:process.env.RELAY_TEST_CLIENT_WAIT!=='1',timeout:85000},async t=>{
    const ctx=fixture(t,{elm:mock('elm')});
    const {post}=await desk(t,ctx,false);
    const grant=ctx.owner([...options('elm'),'--confirm']);
    const job=ctx.call(grant,'worker_spawn',task());
    const child=spawn(process.execPath,[cli,'call','api','live',grant.policy,'worker_wait'],
      {env:ctx.env,cwd:ctx.root,stdio:['pipe','pipe','pipe']});
    t.after(()=>{if(child.exitCode===null)child.kill()});
    const done=once(child,'close');
    let out='',err='';
    child.stdout.on('data',data=>out+=data);
    child.stderr.on('data',data=>err+=data);
    child.stdin.end(JSON.stringify({job_id:job.job_id,after_event:job.event,seconds:62}));
    assert.equal((await done)[0],0,err);
    const answer=JSON.parse(out);
    assert.equal(answer.timed_out,true);
    assert.equal(answer.status,'awaiting_confirmation');
    assert.equal(answer.event,job.event);
    await post('cancel',{id:job.job_id});
  });

test('超限或畸形单行不会断开 stdio，后续工具清单正常返回',async t=>{
  const {owner,root,env}=fixture(t,{elm:mock('elm')});
  const grant=owner([...options('elm'),'--confirm']);
  const child=spawn(process.execPath,[cli,'serve','api','live',grant.policy],{cwd:root,env,stdio:['pipe','pipe','ignore']});
  const done=once(child,'exit');
  t.after(()=>{if(child.exitCode===null)child.kill()});
  const messages=[];
  createInterface({input:child.stdout}).on('line',line=>messages.push(JSON.parse(line)));
  const send=v=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...v})+'\n');
  send({id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'offline',version:'1'}}});
  await until(()=>messages.some(v=>v.id===1&&v.result));
  send({method:'notifications/initialized'});
  child.stdin.write('invalid-json\n'+'x'.repeat(8*1024*1024+5)+'\n');
  send({id:2,method:'tools/list',params:{}});
  const list=await until(()=>messages.find(v=>v.id===2));
  assert.ok(messages.some(v=>v.error?.message==='message_too_large'));
  assert.deepEqual(list.result.tools.map(v=>v.name),grant.tools);
  const wait=list.result.tools.find(v=>v.name==='worker_wait');
  assert.equal(wait.inputSchema.properties.seconds.maximum,85);
  child.stdin.end();
  assert.equal((await done)[0],0);
});

test('聚合网关本机入口在受限授权预览中标明范围，切换路由策略后旧授权失效',async t=>{
  const ctx=fixture(t);
  const {post}=await desk(t,ctx,false);
  const sites=async()=>post('action',{action:'local_sites',op:'list'});
  const register=async(op,strict_destination)=>post('action',{action:'local_sites',op,operation_id:randomUUID(),
    expected_hash:(await sites()).registry_hash,provider:'loop',baseURL:'http://127.0.0.1:3425/v1',model:'loop-model',
    endpoint_scope:'loopback',confirmed_local:true,auth_mode:'none',upstream_gateway:true,strict_destination});
  await register('register',false);
  const request=options('loop');
  const preview=ctx.owner(request);
  assert.equal(preview.endpoint_scope,'loopback');
  assert.equal(preview.upstream_gateway,true);
  assert.equal(preview.strict_destination,false);
  assert.doesNotMatch(JSON.stringify(preview),/127\.0\.0\.1|3425|WORKER_/);
  const old=ctx.owner([...request,'--confirm']);
  await register('edit',true);
  const updated=ctx.owner(request);
  assert.equal(updated.strict_destination,true);
  assert.notEqual(updated.destination,preview.destination);
  ctx.call(old,'worker_spawn',task(),'TARGET');
  assert.equal((await post('list')).jobs.length,0);
})
