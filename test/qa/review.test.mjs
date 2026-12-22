import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {load,textItem,user} from './drivers.mjs';
import {sha} from './fixture.mjs';
import {ledgerTest} from './evidence.mjs';

const fixture=await load(true,true);
const {api,make,url,tmp}=fixture;
const childEnv={LOCALAPPDATA:tmp,APPDATA:tmp,USERPROFILE:tmp,HOME:tmp,TMPDIR:tmp};
after(()=>fixture.close());
const child=code=>{
  const p=spawnSync(process.execPath,['--input-type=module','-e',
    'import * as api from '+JSON.stringify(url)+';'+code],{env:childEnv,cwd:tmp,timeout:10000});
  assert.equal(p.status,0,p.stderr.toString());
  return JSON.parse(p.stdout);
};
function active(){
  const r=make('离线审阅');
  r.status='running';api.persist(r);
  return r;
}
function threshold(){
  const r=active();
  api.recordInteractions(r,[user('保留原始目标')],Array.from({length:89},(_,i)=>textItem('项目 '+i)));
  api.persist(r);
  assert.ok(api.shouldRollover(r));
  return r;
}

test('已构建 MCP 进程和源码进程共享事件、队列、幂等回执',async t=>{
  const root=path.resolve(process.env.RELAY_TEST_PLUGIN||'dist/relay-workers');
  const server=path.join(root,'server.mjs');
  const hash=sha(fs.readFileSync(server));
  assert.ok(fs.readFileSync(path.join(root,'SHA256SUMS'),'utf8').includes(hash+'  server.mjs'));
  t.diagnostic('server.mjs '+hash);
  api.store();
  fs.copyFileSync(path.join(tmp,'profiles.json'),path.join(api.state,'profiles.json'));
  const r=active();
  const client=new Client({name:'QA',version:'2'});
  const transport=new StdioClientTransport({command:process.execPath,args:[server],cwd:tmp,env:{...childEnv,RELAY_MCP_PROFILE:'full'},stderr:'pipe'});
  try{
    await client.connect(transport);
    const tools=(await client.listTools()).tools;
    assert.equal(tools.length,40);
    assert.equal(new Set(tools.map(x=>x.name)).size,40);
    const args={job_id:r.id,operation_id:'once',expected_version:r.event,message:'仅一次'};
    const send=async()=>client.callTool({name:'worker_enqueue',arguments:args});
    const a=await send();
    assert.ok(!a.isError,a.content[0].text);
    const mid=JSON.parse(a.content[0].text).message_id;
    assert.equal(api.enqueue(r.id,args.message,args.operation_id,args.expected_version),mid);
    assert.equal(JSON.parse((await send()).content[0].text).message_id,mid);
    assert.deepEqual(api.messages(r.id),[{id:mid,message:'仅一次'}]);
    assert.equal(api.eventsSince(r.id,r.event).length,1);
  }finally{await client.close()}
});

test('交接材料保留仍有效的早期用户约束',()=>{
  const r=active(),constraint='新增要求 请保留两份报告';
  api.recordInteractions(r,[user(constraint)],[textItem('已记录')]);
  api.persist(r);
  api.recordInteractions(r,[user(constraint),user('另加日期')],Array.from({length:14},(_,i)=>textItem('检查 '+i)));
  api.persist(r);
  assert.ok(api.factsSince(r.id,0,'interaction').some(x=>x.data.text===constraint));
  const prompt=api.handoffPrompt(n=>api.handoffText(r,n),[],[]);
  assert.ok(prompt.includes('另加日期'));
  assert.ok(prompt.includes(constraint),'旧约束仍在事实表中，交接时缺失');
});

test('压缩尚未确认时其他进程只排队，不能投递或切换世代',async()=>{
  const r=threshold();
  const opts={threadId:'t',signal:new AbortController().signal,allowed:()=>true,verify:async()=>true};
  let release;
  const operation=api.compactJob(r,{...opts,server:{compact:()=>new Promise(resolve=>{release=resolve})}});
  const observed=child(`
    const id='${r.id}';
    const r=api.read(id);
    api.enqueue(id,'压缩期间到达');
    let claimed=false;
    try{claimed=!!api.claimMessage(id,0)}catch{}
    console.log(JSON.stringify({state:r.context.compact.state,claimed,rolloverAllowed:api.canRollover(r)}));
  `);
  release({threadId:'t',generation:0,itemId:'item',turnId:'turn'});
  const status=await operation;
  assert.equal(status,'compacted');
  assert.equal(api.messages(r.id).length,1);
  assert.deepEqual(observed,{state:'running',claimed:false,rolloverAllowed:false});
});

test('压缩中失去连接后能识别未核实边界，防止旧历史触发交接',async()=>{
  const r=threshold();
  const state=child(`
    const r=api.read('${r.id}');
    r.pid=process.pid;api.persist(r);
    await api.compactJob(r,{threadId:'t',signal:new AbortController().signal,allowed:()=>true,verify:async()=>true,
      server:{compact:()=>{console.log(JSON.stringify(api.read(r.id).context.compact.state));process.exit(0)}}});
  `);
  assert.equal(state,'running');
  api.recoverOrphans();
  const live=api.read(r.id);
  assert.equal(live.status,'interrupted');
  assert.equal(live.context.compact.state,'uncertain');
  assert.ok(api.readCheckpoint(r.id,live.context.compact.checkpoint));
  assert.equal(api.canRollover(live),false,'未核实压缩结果时仍允许自动交接');
});

test('最后的指令被脱敏后不会在同一请求重复计数',()=>{
  const r=active();
  const raw=[user('离线示例 qa@example.invalid')];
  const checked=structuredClone(raw);
  api.recordInteractions(r,raw,[]);
  assert.equal(api.inspectPayload({input:checked},false,'').blocked,false);
  assert.notDeepEqual(raw,checked);
  api.recordInteractions(r,checked,[textItem('完成')]);
  assert.equal(r.context.userCount,1);
  assert.equal(r.interactions,2);
});


test('真实子进程测试证据必须匹配开始和完成回执',()=>{
  const r=make('独立成果核验');
  fs.writeFileSync(path.join(tmp,'ledger.test.mjs'),`
    import assert from 'node:assert/strict';
    import test from 'node:test';
    import fs from 'node:fs';
    test('核对文件',()=>assert.equal(fs.readFileSync('ledger.txt','utf8'),'约束'));
  `);
  fs.writeFileSync(path.join(tmp,'ledger.txt'),'约束');
  const {command,evidence,test:proc}=ledgerTest(tmp);
  assert.equal(proc.status,0,proc.stdout);
  r.status='answered';
  const scope=['ledger.txt'];
  const check=events=>{
    r.result={answer:'完成',evidence:events};
    return api.review(r,[command],scope).verified;
  };
  assert.equal(check([evidence[1]]),false);
  assert.equal(check([evidence[0],{...evidence[1],arguments_sha256:sha('changed')}]),false);
  assert.equal(check([...evidence,{tool:'write_file'}]),false);
  const files=api.snapshot(r),after=new Map(files);
  after.set('ledger.txt',fs.readFileSync(path.join(tmp,'ledger.txt')));
  r.result={...api.policy.save(r.id,files,after,r.job,evidence),answer:'完成',evidence};
  const reviewed=api.review(r,[command],scope);
  assert.equal(reviewed.tests[0].matched,true);
  assert.deepEqual(reviewed.verified_commands,[command]);
  assert.equal(reviewed.verified,true);
  assert.equal(reviewed.user_accepted,false);
});

test('压缩回执未核实时禁止休眠并释放原环境',async()=>{
  const r=threshold();
  r.status='answered';r.result={answer:'等待核对'};api.persist(r);
  const abort=new AbortController();
  const status=await api.compactJob(r,{threadId:'t',signal:abort.signal,
    allowed:()=>true,verify:async()=>true,server:{compact:async()=>{
      abort.abort();
      throw Error('已断开');
    }}});
  assert.equal(status,'blocked');
  const live=api.read(r.id);
  assert.equal(live.context.compact.state,'uncertain');
  const now=Date.parse(live.updated)+601000;
  assert.throws(()=>api.sleepJob(r.id,live.event,now),/休眠/);
});

test('成功、失败和待核实压缩只累计本次真实用量一次',async()=>{
  for(const state of ['completed','failed','uncertain']){
    const r=threshold(), abort=new AbortController();
    const usage={total_tokens:17,input_tokens:10,output_tokens:7,input_tokens_details:{cached_tokens:3}};
    const result=await api.compactJob(r,{threadId:'measured',signal:abort.signal,
      allowed:()=>true,verify:async()=>true,server:{compact:async o=>{
        o.observedUsage(usage);
        o.observedUsage(usage);
        if(state==='uncertain')abort.abort();
        if(state!=='completed')throw Error('模拟压缩中断');
        return {threadId:'measured',generation:o.generation,itemId:'item1',turnId:'t1',usage};
      }}});
    const saved=api.read(r.id);
    assert.equal(result,{completed:'compacted',failed:'handoff',uncertain:'blocked'}[state]);
    assert.equal(saved.context.compact.state,state);
    assert.deepEqual([saved.meter.used,saved.meter.input,saved.meter.output,saved.meter.cached],[17,10,7,3]);
    assert.equal(saved.meter.compactions??0,state==='completed'?1:0);
  }
});
