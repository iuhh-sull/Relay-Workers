import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {ledgerTest} from './evidence.mjs';
import {load,options,user,textItem,call,result,candidate,completed,unavailable,encode} from './drivers.mjs';
import {reports,sha} from './fixture.mjs';
import {server} from './contexts.mjs';

const seed='relay-v2:1000:20261215';
const env=await load(true,true);
const c=options(env,seed);
const {tmp,clock,int}=c;
let {api}=c;
const dateNow=Date.now;
const report={seed,node:process.version,utc:new Date().toISOString(),bundle:env.sha256,
  retries:[],boundaries:[],takeovers:[],reloads:[],cycles:[],pass:false};
const pathOut=path.join(reports,'continuous.json');
const saveReport=()=>fs.writeFileSync(pathOut,JSON.stringify(report,null,2)+'\n');
const file=path.join(tmp,'ledger.txt');
const client={apiKey:'synthetic-qa',baseURL:'https://example.invalid/v1'};
const task='把每条用户要求逐行写入 ledger.txt，保留顺序并核对 SHA256。';
const draft='下一条尚未发送的指令';
const effort='persistent';
const signal=new AbortController().signal;
const expected=[],executed=new Set(),scope=['ledger.txt'];
let r,guard,lease,screen,history=[],verified=0;
Date.now=clock.now;

function facts(kind){
  const all=[];
  for(let page;(page=api.factsSince(r.id,all.at(-1)?.cursor??0,kind)).length;)all.push(...page);
  return all;
}
function contents(){return expected.join('\n')+'\n'}
function reboot(){
  guard=new api.ExecutionGuard();lease=new api.ControlLease(clock.now);screen=new api.ScreenBuffer();
}
function checkIdentity(){
  const saved=api.read(report.job);
  assert.deepEqual([saved.id,saved.provider,saved.model,saved.job.effort,saved.job.task,saved.context.draft,saved.staged],
    [report.job,'demo','sim',effort,task,draft,report.baseline]);
  assert.equal(saved.interactions,r.interactions);
  assert.equal(saved.meter.used,r.meter.used);
}

async function send(cycle,phase,input,output){
  let commits=0;
  const wire=[];
  const injected=cycle===1||cycle%23===0||cycle===199;
  const relay=api.interactiveRelay(r,client,signal,{
    clock,request:async(url,init)=>{
      assert.equal(url,client.baseURL+'/responses');
      wire.push(init.body.toString());
      if(wire.length===1&&injected){
        report.retries.push({cycle,phase,status:503});
        return unavailable({'retry-after':String(int(3,7))});
      }
      clock.advance(int(50,250));
      return new Response(completed(output,{reasoning:{effort},usage:{input_tokens:21,output_tokens:8,total_tokens:29}}));
    },committed:(incoming,accepted)=>{
      assert.deepEqual(incoming,input);
      assert.deepEqual(accepted,output);
      guard.commit(accepted);
      api.recordInteractions(r,incoming,accepted);
      r.context.terminal={pending:guard.ids,uncertain:guard.uncertain};
      commits++;
    }
  });
  const req=encode({model:'sim',stream:true,input,reasoning:{effort},
    tools:[{name:'read_file',type:'function'},{name:'write_file',type:'function'}]});
  const response=await relay(req);
  assert.equal(response.code,200);
  assert.equal(commits,1);
  assert.equal(wire.length,injected?2:1);
  assert.equal(new Set(wire).size,1);
  assert.deepEqual([r.meter.sent_effort,r.meter.effort],[effort,effort]);
}

function execute(x,message){
  const id=x.call_id,execution_id=sha(id).slice(0,32);
  const args=JSON.parse(x.arguments);
  assert.equal(args.path,'ledger.txt');
  assert.ok(!executed.has(id));executed.add(id);
  const event={execution_id,tool:x.name};
  assert.equal(guard.event({...event,state:'started'}),true);
  if(x.name==='write_file'){
    assert.equal(args.text,contents());
    assert.ok(args.text.endsWith(message+'\n'));
    fs.writeFileSync(file,args.text);
  }else assert.equal(x.name,'read_file');
  const data=fs.readFileSync(file,'utf8');
  assert.equal(data,contents());
  assert.equal(guard.event({...event,state:'finished'}),true);
  return result(id,sha(data));
}

async function boundary(cycle){
  const step=report.boundaries.length+1;
  const fail=['503','disconnect','failed','wrong'][Math.floor(step/3)-1];
  const fault=step%3===0?fail:step%2?'late':'none';
  const service=server({...c,api,tag:'boundary-'+step},fault);
  const before=r.meter.used;
  const threadId='thread-'+(r.generation??0);
  const opts={server:service.rpc,threadId,signal,allowed:()=>!lease.controlled()&&!guard.uncertain,
    verify:async receipt=>{
      const ok=receipt.threadId===threadId&&receipt.generation===(r.generation??0)&&
        fs.readFileSync(file,'utf8')===contents()&&history.length>2&&
        api.readCheckpoint(r.id,r.context.compact.checkpoint).record.interactions===r.interactions;
      if(ok)verified++;
      return ok;
    }};
  const operation=api.compactJob(r,opts);
  assert.equal(await api.compactJob(r,opts),'blocked');
  const status=await operation;
  service.check();
  assert.equal(status,step%3===0?'handoff':'compacted');
  const cp=api.readCheckpoint(r.id,r.context.compact.checkpoint);
  assert.equal(cp.record.interactions,r.interactions);
  assert.equal(cp.record.context.window,90);
  assert.equal(before,r.meter.used);
  const record={cycle,position:r.interactions,fault,status,checkpoint:cp.sha256,operation:r.context.compact.op};
  if(status==='handoff'){
    const prompt=api.handoffText(r);
    assert.ok(prompt.includes(task)&&prompt.includes(expected.at(-1)));
    await candidate({...c,api},prompt,'disconnect',effort);
    assert.equal(api.read(r.id).generation,r.generation);
    await candidate({...c,api},prompt,'none',effort);
    api.completeRollover(r,prompt);
    api.persist(r);
    history=[user(prompt)];
    record.handoff=r.context.lastHandoff;
  }else{
    assert.equal(r.context.compact.state,'completed');
    history=[textItem('已保存 '+cycle+' 行，摘要 '+sha(contents()))];
  }
  assert.equal(r.context.window,0);
  assert.equal(api.shouldRollover(r),false);
  checkIdentity();
  report.boundaries.push(record);
  saveReport();
}

function verifyArtifact(){
  fs.writeFileSync(path.join(tmp,'ledger.test.mjs'),`
    import test from 'node:test';
    import assert from 'node:assert/strict';
    import {readFileSync} from 'node:fs';
    import {createHash} from 'node:crypto';
    test('200 条指令逐行比对',()=>{
      const actual=readFileSync('ledger.txt','utf8');
      assert.deepEqual(actual.trimEnd().split('\\n'),${JSON.stringify(expected)});
      assert.equal(createHash('sha256').update(actual).digest('hex'),'${sha(contents())}');
    });`);
  const {test,command,evidence}=ledgerTest(tmp);
  assert.equal(test.status,0,test.stdout);
  const after=new Map([['ledger.txt',fs.readFileSync(file)]]);
  const saved=api.policy.save(r.id,api.snapshot(r),after,r.job,evidence);
  r.status='answered';r.result={...saved,evidence,answer:r.summary};
  api.persist(r);
  assert.equal(api.review(r,['node --test wrong.mjs'],scope).verified,false);
  const receipt=api.recordReview(r.id,'verification',[command],scope,'verify',r.event);
  const review=api.readReview(r.id,receipt.version);
  assert.equal(receipt.digest,review.digest);
  assert.deepEqual(review.unverified,[]);
  assert.equal(review.verified,true);
  assert.equal(review.tests[0].matched,true);
  assert.deepEqual(review.verified_commands,[command]);
  assert.equal(review.user_accepted,false);
  assert.equal(review.changes[0].sha256,sha(contents()));
  report.artifact={digest:receipt.digest,command,code:test.status,tests_sha256:review.tests_sha256,
    execution_id:evidence[0].execution_id,arguments_sha256:evidence[0].arguments_sha256,result_sha256:evidence[1].result_sha256,sha256:review.changes[0].sha256,
    patch_sha256:review.patch_sha256,manifest_sha256:review.manifest_sha256,verified:review.verified};
}

try{
  r=api.create(crypto.randomUUID(),api.jobInput.parse({task,effort,continuity:{enabled:true,threshold:90},provider:'demo',approved_providers:['demo'],
    classification:'public',workspace:'isolated-copy',tools:['filesystem'],token_budget:100000,max_turns:500}),'demo',new Map());
  report.job=r.id;report.baseline=r.staged;
  r.context.draft=draft;r.status='running';api.persist(r);
  reboot();saveReport();
  for(let cycle=1;cycle<=200;cycle++){
    const message='要求 '+cycle+' 编号 '+int(10000,99999)+(cycle>=81?' 附带校验':'');
    const mid=api.enqueue(r.id,message,'message-'+cycle);
    assert.equal(api.enqueue(r.id,message,'message-'+cycle),mid);
    if(cycle%47===0){
      assert.equal(guard.uncertain,false);
      api.saveTerminalSnapshot(r.id,{generation:r.generation??0,seq:cycle,data:expected.at(-1)});
      api.closeStorage();
      api=await import(env.url+'?reload='+cycle);
      reboot();
      r=api.read(report.job);
      assert.equal(api.readTerminalSnapshot(r.id).data,expected.at(-1));
      assert.equal(api.messages(r.id)[0].id,mid);
      assert.equal(fs.readFileSync(file,'utf8'),contents());
      report.reloads.push(cycle);
    }
    if(cycle%37===0){
      const owner='page-'+cycle,{generation}=lease.control({owner,op:'acquire'});
      screen.write(Buffer.from(message));
      lease.assert(owner,generation);
      assert.throws(()=>lease.control({op:'acquire',owner:'old'}),/接管/);
      r.context.terminal={controlled:true};api.persist(r);
      assert.equal(api.canRollover(r),false);
      lease.control({owner,generation,op:'release'});
      assert.throws(()=>lease.assert(owner,generation),/失效/);
      assert.equal(Buffer.from(screen.since(0).items.at(-1).data,'base64').toString(),message);
      r.context.terminal={controlled:false};api.persist(r);
      report.takeovers.push(cycle);
    }
    const claim=api.claimMessage(r.id,r.generation??0);
    assert.equal(claim.id,mid);
    assert.equal(claim.message,message);
    api.settleMessage(r.id,claim.delivery_id,'accepted');
    expected.push(message);
    const input=[...history,user(claim.message)];
    const actions=[{...call('write-'+cycle),name:'write_file',arguments:JSON.stringify({path:'ledger.txt',text:contents()})},
      {...call('read-'+cycle),arguments:JSON.stringify({path:'ledger.txt'})}];
    const first=[{...textItem('记录第 '+cycle+' 条'),phase:'commentary'},...actions];
    await send(cycle,'before-tools',input,first);
    assert.equal(r.interactions,cycle*5-1);
    assert.equal(api.canRollover(r),false);
    const returns=actions.map(x=>execute(x,message));
    assert.deepEqual(guard.reconcile(returns),returns);
    assert.deepEqual(guard.reconcile(returns),[]);
    const next=[...input,...first,...returns];
    const answer=[textItem('已记录 '+cycle+' 条，摘要 '+sha(contents()))];
    await send(cycle,'after-tools',next,answer);
    history=[...next,...answer];
    assert.equal(r.interactions,cycle*5);
    assert.equal(r.context.latestUser,message);
    assert.equal(api.shouldRollover(r),cycle%18===0);
    if(api.shouldRollover(r))await boundary(cycle);
    checkIdentity();
    report.cycles.push([cycle,r.interactions,r.meter.attempts,r.meter.tools,r.generation??0,sha(contents())]);
  }
  const interactions=facts('interaction').map(x=>x.data);
  assert.deepEqual(interactions.map(x=>x.seq),Array.from({length:1000},(_,i)=>i+1));
  assert.deepEqual(interactions.filter(x=>x.kind==='user').map(x=>x.text),expected);
  assert.deepEqual(facts('message').map(x=>x.data.text),expected);
  assert.deepEqual(facts('handoff').map(x=>x.data.to_generation),[1,2,3]);
  assert.equal(api.messages(r.id).length,0);
  assert.equal(executed.size,400);
  assert.equal(verified,8);
  assert.deepEqual([r.meter.turns,r.meter.used,r.meter.tools,r.meter.attempts,r.meter.retries,r.meter.compactions,r.meter.handoffs],
    [411,400*29,400,411+report.retries.length,report.retries.length,8,3]);
  verifyArtifact();
  report.meter=r.meter;report.pass=true;report.interactions=interactions.length;
  console.log(JSON.stringify({pass:true,meter:r.meter,artifact:report.artifact}));
}finally{
  Date.now=dateNow;saveReport();api.closeStorage();env.close();
}
