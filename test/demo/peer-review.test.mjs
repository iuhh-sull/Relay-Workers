import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {desk,sandbox,until,mcp} from './helpers.mjs';

async function example(t){
 const home=sandbox(t),app=await desk(t,home);
 const {post,server,state}=app;
 const {id}=await post('new',{provider:'xingchi',task:'仅限原助手的要求 18',access:'write',
   files:[{file:'exclude.md',data:Buffer.from('未选材料留在原任务').toString('base64')}]});
 const detail=(key=id)=>post('detail',{id:key});
 const peer=(op,params,code)=>post('action',{action:'local_peer_review',op,...params},code);
 await post('confirm',{id,revision:1});
 const d=await until(async()=>{const x=await detail();return x.status==='answered'&&x});
 const call=await mcp(t,home,server);
 await call('assistant_create',{assistant_id:'交叉审查',expected_version:0,operation_id:randomUUID(),
  values:{model_reasoning_effort:'high'}});
 const fields={job_id:id,reply:d.reply,expected_version:d.event,assistant_id:'交叉审查',config_version:1,provider:'xingchi',
   include_answer:false,note:'请检查统计结果',files:d.files.map(({file,sha256})=>({file,sha256}))};
 const preview=await peer('preview',fields);
 const send={...fields,expires_at:preview.expires_at,proof:preview.proof,operation_id:randomUUID()};
 const file=path.join(state,'jobs',id,'turns','1','files','summary.md');
 return {app,home,detail,peer,call,id,d,post,fields,preview,send,file};
}

test('只交所选成果，另起只读会话，回包丢失、两窗口并发和重启可按原回执取回',async t=>{
 const {id,d,detail,call,peer,preview,send,app,post,home}=await example(t);
 assert.equal(preview.files.length,1);
 assert.match(preview.files[0].text,/合计 18/);
 assert.equal(preview.files[0].sha256,d.files[0].sha256);
 assert.doesNotMatch(JSON.stringify(preview),/未选材料|exclude\.md|仅限原助手/);
 assert.equal((await post('list')).jobs.length,1);
 const [a,b]=await Promise.all([peer('create',send),peer('create',send)]);
 assert.deepEqual(a,b);
 assert.equal(a.delivered,false);
 assert.equal(a.version,d.event+1);
 assert.equal((await post('list')).jobs.length,2);
 const q={job_id:id,operation_id:a.operation_id};
 assert.deepEqual(await peer('receipt',q),a);
 const source=await detail();
 assert.equal(source.status,'answered');
 assert.equal(source.decision,undefined);
 assert.equal(source.reviews[0].current,true);
 assert.equal(source.reviews[0].id,a.id);
 assert.deepEqual(source.queue,[]);
 const events=await call('worker_events',{job_id:id,after_event:d.event});
 assert.ok(!JSON.stringify(events).includes(a.id));
 const child=await detail(a.id);
 assert.equal(child.status,'awaiting_confirmation');
 assert.equal(child.role,'reviewer');
 assert.equal(child.level,'read');
 assert.equal(child.network,'disabled');
 assert.equal(child.effort,'high');
 assert.equal(child.assistant_id,'交叉审查');
 assert.deepEqual(child.review_of,{id,reply:1});
 assert.equal(child.inputs.length,1);
 assert.deepEqual(child.tools,['filesystem']);
 assert.equal(child.inputs[0].sha256,d.files[0].sha256);
 assert.equal(child.usage.attempts,undefined);
 assert.equal(child.task,send.note);
 assert.doesNotMatch(child.preview,/未选材料|exclude\.md|仅限原助手|合计 18/);
 await peer('create',{...send,note:'改变原意'},400);
 await peer('create',{...send,operation_id:randomUUID()},400);
 await post('close',{id,expected_version:source.event});
 await until(async()=>(await detail()).status==='completed');
 await app.stop();
 const restart=await desk(t,home);
 assert.deepEqual(await restart.post('action',{action:'local_peer_review',op:'receipt',...q}),a);
 assert.equal((await restart.post('detail',{id})).reviews[0].id,a.id);
});
test('审查预览绑定原答复、助手、文件内容、外发范围及有效期，拒绝后无半成品',async t=>{
 const {post,id,d,fields,peer,send,detail,file,app}=await example(t);
 for(const change of [{proof:'0'.repeat(64)},{include_answer:true},{note:'新要求'},{files:[]},{queue:true},
  {config_version:2},{assistant_id:'default',config_version:0},{expires_at:1},{reply:2},{network:'public-search'},
  {files:[{file:'exclude.md',sha256:fields.files[0].sha256}]},{files:[...fields.files,...fields.files]}])
  await peer('create',{...send,...change},400);
 await peer('preview',{...fields,files:[]},400);
 const original=fs.readFileSync(file);
 fs.writeFileSync(file,'另一份文件');
 await peer('create',send,400);
 fs.writeFileSync(file,original);
 const ceiling={action:'local_assistant_ceiling',op:'save',assistant_id:'交叉审查',expectedVersion:0,
  operationId:randomUUID(),policy:{providers:null,public_search:false,allow_whole_bundle:false,max_access:'text'}};
 await post('action',ceiling);
 await peer('create',send,400);
 await peer('preview',fields,400);
 assert.deepEqual(fs.readdirSync(path.join(app.state,'jobs')),[id]);
 assert.equal((await detail()).event,d.event);
 assert.equal((await peer('receipt',{job_id:id,operation_id:send.operation_id})).state,'unknown');
});
test('纯文字独立审查可单独排队，原任务追问后仅保留旧轮次关系',async t=>{
 const {post,id,fields,peer,detail,d}=await example(t);
 const request={...fields,files:[],include_answer:true,queue:true};
 const p=await peer('preview',request);
 assert.ok(p.prompt.includes(d.answer));
 assert.doesNotMatch(p.prompt,/仅限原助手|未选材料/);
 const a=await peer('create',{...request,operation_id:randomUUID(),proof:p.proof,expires_at:p.expires_at});
 const child=await detail(a.id);
 assert.ok(['queued','awaiting_confirmation'].includes(child.status));
 assert.equal(child.task_scope.access,'text');
 assert.deepEqual(child.inputs,[]);
 assert.deepEqual(child.tools,[]);
 await post('draft',{id,text:'统计 77',operation_id:randomUUID(),expected_version:a.version});
 const next=await until(async()=>{const x=await detail();return x.status==='answered'&&x.reply===2&&x});
 assert.equal(next.reviews[0].reply,1);
 assert.equal(next.reviews[0].current,false);
 assert.ok(!(await detail(a.id)).task.includes('统计 77'));
});

test('按文件交给开发或测试，新任务单独授权，不继承站点以外的执行、消息和原材料',async t=>{
 const {fields,peer,detail,d,post,id,call}=await example(t);
 const run=(op,params,code)=>post('action',{action:'local_next_stage',op,...params},code);
 const targets={...fields,role:'tester',access:'exec',note:'核对获准的数字并输出测试说明'};
 await peer('preview',targets,400);
 await run('preview',{...targets,role:'reviewer'},400);
 await run('preview',{...targets,access:'text'},400);
 await run('preview',{...targets,access:'read',include_answer:true,files:[]},400);
 await run('preview',{...targets,network:'public-search'},400);
 const p=await run('preview',targets);
 assert.equal(p.access,'exec');assert.equal(p.role,'tester');
 assert.doesNotMatch(JSON.stringify(p),/仅限原助手|exclude.md|未选材料/);
 assert.match(p.files[0].text,/合计 18/);
 const op=randomUUID(),q={...targets,proof:p.proof,expires_at:p.expires_at,operation_id:op};
 await run('create',q,400);
 await run('create',{...q,allow_execution:false},400);
 await run('create',{...q,role:'developer',allow_execution:true},400);
 await run('create',{...q,access:'write',allow_execution:false},400);
 assert.equal((await detail()).event,d.event);
 const [one,two]=await Promise.all([true,true].map(()=>run('create',{...q,allow_execution:true})));
 assert.deepEqual(one,two);
 assert.deepEqual(await run('receipt',{job_id:id,operation_id:op}),one);
 assert.equal((await peer('receipt',{job_id:id,operation_id:op})).state,'unknown');
 const child=await detail(one.id);
 assert.equal(child.role,'tester');
 assert.deepEqual(child.previous_stage,{id,reply:1});
 assert.equal(child.level,'exec');
 assert.equal(child.network,'disabled');
 assert.equal(child.status,'awaiting_confirmation');
 assert.equal(child.task_scope.fallback,false);
 assert.equal(child.usage.turns,0);
 assert.equal(child.review_of,undefined);
 assert.deepEqual(child.inputs.map(x=>x.file),['summary.md']);
 assert.doesNotMatch(child.task,/仅限原助手|exclude.md|未选材料/);
 const parent=await detail();
 assert.equal(parent.reviews,undefined);
 assert.equal(parent.next_stages[0].role,'tester');
 assert.equal(parent.next_stages[0].id,one.id);
 assert.equal(parent.next_stages[0].current,true);
 assert.equal(parent.decision,undefined);
 assert.ok(!JSON.stringify(await call('worker_events',{job_id:id,after_event:d.event})).includes(one.id));
 await post('action',{action:'local_task_scope',op:'narrow',job_id:one.id,revision:child.revision,
  expected_version:child.event,operation_id:randomUUID(),level:'read',files:['summary.md'],search:false});
 assert.equal((await detail(one.id)).level,'read');
});

test('依据文字要求返工时可从空白副本开始，目标助手上限与最新选择均生效',async t=>{
 const {fields,detail,post}=await example(t);
 const run=(op,params,code)=>post('action',{action:'local_next_stage',op,...params},code);
 const targets={...fields,role:'developer',access:'write',include_answer:true,files:[],note:'按核对过的结果返工'};
 const p=await run('preview',targets);
 assert.ok(p.prompt.includes((await detail()).answer));
 const q={...targets,operation_id:randomUUID(),proof:p.proof,expires_at:p.expires_at,allow_execution:false};
 const ceiling={action:'local_assistant_ceiling',op:'save',assistant_id:fields.assistant_id,expectedVersion:0,
  operationId:randomUUID(),policy:{providers:null,public_search:false,allow_whole_bundle:false,max_access:'read'}};
 await post('action',ceiling);
 await run('create',q,400);
 await run('preview',targets,400);
 const task={...targets,access:'text'};
 const p2=await run('preview',task);
 const child=await run('create',{...q,access:'text',operation_id:randomUUID(),proof:p2.proof,expires_at:p2.expires_at});
 const saved=await detail(child.id);
 assert.equal(saved.task_scope.access,'text');
 assert.deepEqual(saved.inputs,[]);
 assert.deepEqual(saved.tools,[]);
 assert.equal(saved.status,'awaiting_confirmation');
});
