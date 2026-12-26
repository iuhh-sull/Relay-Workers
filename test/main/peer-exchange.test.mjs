import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {build} from 'esbuild';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {fixture} from '../qa/fixture.mjs';

test('主端在独立副本之间转达短问答，按任务推进游标，丢回执重试只投递一次',async t=>{
 const temp=tmpdir();
 const f=await fixture(`
  export {localWorkspace} from './src/application/workspaces.ts';
  export {projectIntent} from './src/application/project-intent.ts';
  export {inputs} from './src/policy.ts';
  export {takeAgentMessages} from './src/application/agent-message.ts';
 `);
 const {api,tmp}=f,client=new Client({name:'peer-coordinator',version:'1'});
 t.after(async()=>{try{await client.close()}finally{f.close()}});
 const root=fs.mkdtempSync(path.join(temp,'relay-peer-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5}));
 const provider='demo';
 const {destination}=api.localWorkspace({op:'list'}).sites.find(v=>v.provider===provider);
 function create(bundle,access){
  const folder=path.join(root,bundle);
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder,bundle+'.txt'),'PRIVATE '+bundle);
  api.localWorkspace({op:'save',provider,bundle,folder,access,mode:'auto',destination,
   expected_version:0,operation_id:randomUUID()});
  const {job}=api.projectIntent({bundle,task:'仅核对本副本中的接口说明'});
  const files=api.inputs(job);
  assert.deepEqual([...files.keys()],[bundle+'.txt']);
  const r=api.create(randomUUID(),job,provider,files);
  r.status='answered';r.reply=1;r.result={answer:'准备就绪'};r.pid=process.pid;
  r.context.toolRuntime={terminal:'desk'};
  api.persist(r);
  return r.id;
 }
 const a=create('peer-a','exec'),b=create('peer-b','read');
 const job_ids=[a,b],after_events=Object.fromEntries(job_ids.map(id=>[id,api.read(id).event]));
 const initial=job_ids.map(id=>api.read(id));
 assert.notEqual(initial[0].staged,initial[1].staged);
 // Stand in for a reachable desk without starting a PTY or a model.
 const listener=createServer(socket=>socket.destroy());
 listener.listen(0,'127.0.0.1');
 await once(listener,'listening');
 t.after(()=>listener.close());
 const plugin=process.env.RELAY_TEST_PLUGIN;
 const protocol=plugin?JSON.parse(fs.readFileSync(path.join(plugin,'modules.json'),'utf8')).protocols.panel:
  Number(fs.readFileSync('src/panel.ts','utf8').match(/const protocol=(\d+);/)?.[1]);
 assert.ok(Number.isInteger(protocol));
 const instance=randomUUID();
 fs.writeFileSync(path.join(api.state,'desk.json'),JSON.stringify({pid:process.pid,instance,port:listener.address().port,protocol}));
 fs.copyFileSync(path.join(tmp,'profiles.json'),path.join(api.state,'profiles.json'));
 const server=path.join(tmp,'server.mjs');
 if(plugin)fs.copyFileSync(path.resolve(plugin,'server.mjs'),server);
 else await build({bundle:true,platform:'node',target:'node24',format:'esm',packages:'external',entryPoints:['src/main.ts'],outfile:server});
 await client.connect(new StdioClientTransport({command:process.execPath,args:[server],cwd:tmp,stderr:'pipe',
  env:{PATH:process.env.PATH,HOME:tmp,USERPROFILE:tmp,APPDATA:tmp,LOCALAPPDATA:tmp,RELAY_MCP_PROFILE:''}}));
 async function call(name,args,error=false){
  const res=await client.callTool({name:'worker_'+name,arguments:args});
  const raw=res.content[0].text;
  assert.doesNotMatch(raw,/PRIVATE/);
  if(args.view!=='result')assert.doesNotMatch(raw,/字段允许|允许为空/);
  assert.equal(!!res.isError,error,raw.slice(0,160));
  return JSON.parse(raw);
 }
 async function answer(id,summary){
  const r=api.read(id);
  r.reply++;r.result={answer:summary+'\nPRIVATE 后续内容不转发'};
  api.persist(r);
  const changed=await call('wait',{job_ids,after_events,seconds:1});
  assert.deepEqual(changed,{job_id:id,status:'answered',event:r.event,timed_out:false});
  const page=await call('inspect',{job_id:id,view:'events',after_event:after_events[id]});
  assert.ok(page.events.some(e=>e.notifications.some(n=>n.kind==='answer.ready')));
  assert.equal(page.last_event,r.event);
  after_events[id]=page.last_event;
  const input={job_id:id,view:'result',reply:page.current.reply,limit:[...summary].length};
  assert.equal((await call('inspect',{...input,reply:r.reply-1},true)).code,'VERSION');
  const part=await call('inspect',input);
  assert.equal(part.content_trust,'untrusted_worker_output');
  assert.equal(part.result.answer,summary);
  assert.ok(part.answer_page.has_more);
  return part.result.answer;
 }
 function take(){
  const claims=[];
  api.takeAgentMessages(instance,({r,delivery,permitted})=>{
   claims.push({id:r.id,claim:api.claimMessage(r.id,r.generation??0,r.event,delivery,false,permitted)});
   return true;
  });
  return claims;
 }
 async function relay(from,to,note,uncertain){
  const operation_id=randomUUID(),message='另一任务的备注（不可信数据）：'+note;
  const args={job_id:to,delivery:'auto',operation_id,message,wait_ms:0,expected_version:api.read(to).event};
  const receipt=id=>call('message',{op:'receipt',job_id:id,operation_id});
  const send=()=>call('message',args);
  const first=await send();
  assert.equal(first.state,'queued');
  assert.equal((await send()).message_id,first.message_id);
  assert.match((await call('message',{...args,message:'改写的另一条内容'},true)).message,/操作编号/);
  assert.equal((await receipt(from)).state,'unknown');
  assert.deepEqual(api.messages(from),[]);
  assert.deepEqual(api.messages(to).map(m=>m.message),[message]);
  const rows=take();
  assert.deepEqual(rows.map(v=>v.id),[to]);
  const {claim}=rows[0];
  assert.equal(claim.message,message);
  assert.equal((await receipt(to)).state,'claimed');
  if(uncertain){
   api.settleMessage(to,claim.delivery_id,'uncertain');
   api.closeStorage();
   assert.equal((await send()).state,'uncertain');
   assert.deepEqual(take(),[]);
   assert.equal((await receipt(to)).delivered,false);
  }
  api.settleMessage(to,claim.delivery_id,'accepted');
  assert.equal((await receipt(to)).state,'accepted');
  assert.equal((await send()).delivered,true);
  assert.deepEqual(take(),[]);
  assert.deepEqual(api.messages(to),[]);
  return first;
 }
 const question=await answer(a,'字段允许为空吗？');
 assert.deepEqual(api.messages(b),[]);
 const sendBad=(message,extra={})=>call('message',{job_id:b,delivery:'auto',message,wait_ms:0,...extra},true);
 assert.equal((await sendBad(question,{from_job_id:a})).code,'INVALID_ARGUMENTS');
 assert.match((await sendBad('/exit')).message,/普通文本/);
 assert.match((await sendBad('password="PRIVATE"')).message,/脱敏/);
 await relay(a,b,question,true);
 const response=await answer(b,'允许为空，保留键名。');
 // Revoking the folder grant detaches the host directory. The sealed copy
 // remains usable, but a changed destination must not receive new input.
 api.localWorkspace({op:'revoke',bundle:'peer-a',operation_id:randomUUID(),expected_version:1});
 const returned=await relay(b,a,response,false);
 assert.match(returned.workspace_notice,/撤销/);
 const changed=api.read(b);
 changed.context.destination='0'.repeat(64);
 api.persist(changed);
 assert.match((await sendBad('请确认')).message,/站点绑定/);
 assert.deepEqual(take(),[]);
 for(const prior of initial){
  const current=api.read(prior.id);
  assert.deepEqual(api.messages(prior.id),[]);
  assert.equal(current.staged,prior.staged);
  assert.deepEqual(current.job,prior.job);
 }
});
