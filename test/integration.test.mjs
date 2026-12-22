import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import http from 'node:http';
import {once} from 'node:events';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
const runRoot=import.meta.dirname;
fs.mkdirSync(runRoot,{recursive:true});
const here=fs.mkdtempSync(path.join(runRoot,'check-'));
const target=path.resolve(process.env.RELAY_TEST_PLUGIN || 'dist/relay-workers');
const v2=JSON.parse(fs.readFileSync(path.join(target,'.codex-plugin','plugin.json'))).version.startsWith('2.');
const data=path.join(here,v2?'CodexWorkersV2':'CodexWorkers');
const inbox=path.join(data,'inbox','demo');
fs.mkdirSync(inbox,{recursive:true});
fs.writeFileSync(path.join(inbox,'sample.ini'),'count=1\n');
const profiles=JSON.parse(fs.readFileSync('test/fixtures/profiles.json'));
const priorDesk={instance:'908ab3d6-b86e-41df-8c91-c18e10e6e131',port:32324,pid:process.pid};
fs.writeFileSync(path.join(data,'desk.json'),JSON.stringify(priorDesk));
const reqs=[];
let delayed=false;
const server=http.createServer(async(req,res)=>{
 res.setHeader('Content-Type','application/json');
 if(req.url==='/v1/models')return res.end(JSON.stringify({object:'list',data:[{id:'sim',object:'model',owned_by:'test',created:1}]}));
 if(req.url!=='/v1/responses'){res.writeHead(404);return res.end('{}')}
 let raw='';for await(const chunk of req)raw+=chunk;
 const body=JSON.parse(raw);reqs.push(body);
 if(delayed)await new Promise(r=>setTimeout(r,1500));
 const cmd='printf "count=2\\n" > sample.ini; python3 -c "assert open(\'sample.ini\').read().strip()==\'count=2\';print(6*7)"; test ! -e /mnt/c && test ! -e /run/WSL && test ! -e /run/docker.sock && test -z "$OPENAI_API_KEY" && echo offline';
 const fn=body.tools?.some(t=>t.name==='run')&&!raw.includes('function_call_output');
 const message={type:'message',role:'assistant',status:'completed',id:'msg_123',content:[{type:'output_text',text:'simulation OK',annotations:[]}]};
 const output=fn?[{id:'fc_123',type:'function_call',call_id:'call_123',name:'run',arguments:JSON.stringify({command:cmd}),status:'completed'}]:[message];
 const reply={id:'resp_123',object:'response',created_at:1,model:'sim',status:'completed',output,usage:{input_tokens:12,output_tokens:8,total_tokens:20,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0}}};
 res.end(JSON.stringify(reply))
});
server.listen(0,'127.0.0.1');await once(server,'listening');
profiles.providers.sim={backend:'sdk',baseURL:'http://127.0.0.1:'+server.address().port+'/v1',model:'sim',secret:'WORKER_SIM_KEY'};
fs.writeFileSync(path.join(data,'profiles.json'),JSON.stringify(profiles));
const env=Object.fromEntries(['SystemRoot','WINDIR','PATH','Path','TEMP','TMP','USERPROFILE','ProgramFiles','COMSPEC','APPDATA','PATHEXT'].map(k=>[k,process.env[k]]).filter(pair=>pair[1]));
Object.assign(env,{HOME:here,TMPDIR:here,USERPROFILE:here,APPDATA:here});
if(process.env.RELAY_TEST_WSL==='1'&&process.env.RELAY_WSL_DISTRO)env.RELAY_WSL_DISTRO=process.env.RELAY_WSL_DISTRO;
const client=new Client({name:'relay-test',version:'1.0'});
const transport=new StdioClientTransport({command:process.execPath,args:[path.join(target,'server.mjs')],env:{...env,LOCALAPPDATA:here,RELAY_MCP_PROFILE:'full'},stderr:'pipe'});
transport.stderr?.on('data',x=>console.error('server diagnostic',String(x).split('\n').filter(l=>l.length<140).slice(-5)));
await client.connect(transport);
const call=async(name,args={},reject=false)=>{
 const r=await client.callTool({name:'worker_'+name,arguments:args},undefined,{timeout:100000});
 if(reject){assert.ok(r.isError,'expected denial '+name);return}
 if(r.isError)throw Error(r.content[0].text.slice(0,200));
 return JSON.parse(r.content[0].text)
};
const spec={provider:'sim',approved_providers:['sim'],classification:'public',task:'use a synthetic example',open_window:false};
const pending={...spec,provider:'xingchi',approved_providers:['xingchi']};
async function finish(job){
 const args={job_id:job.job_id};
 const status=await call('wait',{...args,seconds:40});
 if(status.status!=='completed')console.log('job diagnostic',status.status,status.error,status.activity);
 assert.equal(status.status,'completed');return (await call('result',args)).result
}
test('MCP end-to-end',async t=>{
 try{
 await t.test('core tools and two defaults',async()=>{
  assert.ok((await client.listTools()).tools.length>=10);
  const l=await call('list');assert.deepEqual(l.providers.slice(0,2).map(x=>x.default_model),['gpt-6.3-astra','gpt-6.3-astra'])
 });
 await t.test('manual gate, append, cancellation, no model request',async()=>{
  const j=await call('spawn',pending);assert.equal(j.status,'awaiting_confirmation');
  assert.match(j.panel,/^http:\/\/127\.0\.0\.1:/);
  const q={job_id:j.job_id};
  const hold=await call('wait',{...q,seconds:1,after_event:j.event});assert.equal(hold.timed_out,true);assert.equal(hold.status,'awaiting_confirmation');
  const first=call('wait_any',{job_ids:[j.job_id],seconds:5});
  const event=call('wait',{...q,seconds:4,after_event:j.event});
  await call('message',{...q,message:'check it'});assert.equal((await event).timed_out,false);
  const activity=await call('events',{...q,after_event:j.event});assert.equal(activity.events.length,1);assert.equal((await call('wait',q)).status,'awaiting_confirmation');
  assert.equal((await call('cancel',q)).status,'cancelled');assert.equal((await call('status',q)).status,'cancelled');assert.equal((await first).status,'cancelled');assert.equal(reqs.length,0)
 });
 await t.test('desk renders without dispatch and rejects foreign origins',async()=>{
  const {url}=await call('panel');
  const protocol=v2?JSON.parse(fs.readFileSync(path.join(target,'modules.json'))).protocols.panel:4;
  assert.ok(Number.isSafeInteger(protocol)&&protocol>0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(data,'desk.json'))).protocol,protocol);
  assert.ok(!url.includes(priorDesk.instance));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data,'desk-'+process.pid+'.json'))),priorDesk);
  const base=new URL(url);
  const page=await fetch(base);
  assert.equal(page.status,200);assert.match(await page.text(),v2?/助手工作台/:/子代理工作台/);
  const cookie=page.headers.get('set-cookie').split(';')[0];
  const post=(op,origin=base.origin)=>fetch(new URL(op,base),{method:'POST',headers:{origin,cookie,'content-type':'application/json'},body:JSON.stringify({id:(base.hash||'').slice(1)})});
  const list=await (await post('list')).json();
  assert.ok(list.jobs.some(j=>j.status==='cancelled'));
  assert.equal((await post('list','https://example.org')).status,403);
  assert.equal(reqs.length,0);
  const close=await fetch(new URL('shutdown',base),{method:'POST',headers:{origin:base.origin,cookie,'content-type':'application/json'},body:JSON.stringify({id:list.jobs[0].id})});
  assert.equal(close.status,200)
 });
 await t.test('scope and data boundaries',async()=>{
  for(const x of [{provider:'keyruo'},{role:'reviewer',tools:['shell'],workspace:'isolated-copy'},{classification:'private'},{task:'password='+'synthetic-only'},{bundle:'../other'},{network:'public-search'},{tools:['shell']},{task:'请联系 demo@example.com'}])await call('spawn',{...pending,...x},true);
  fs.writeFileSync(path.join(inbox,'.env'),'fixture');
  await call('spawn',{...pending,bundle:'demo',workspace:'isolated-copy',classification:'approved-copy',
   tools:['filesystem'],selected_files:[{file:'.env'}]},true);
  fs.unlinkSync(path.join(inbox,'.env'))
 });
 await t.test('concurrent simulated SDK jobs and follow-up',async()=>{
  const {open_window,...j}=spec;
  const results=await call('batch',{jobs:[{...j,role:'analyst',effort:'low'},{...j,role:'reviewer'}],open_window:false});
  const a=await Promise.all(results.map(finish));assert.ok(a.every(x=>x.answer==='simulation OK'));
  assert.ok(reqs.some(x=>x.reasoning?.effort==='low'));assert.ok(reqs.every(x=>x.store===false&&x.model==='sim'));
  await finish(await call('message',{job_id:results[0].job_id,message:'review results'}))
 });
 await t.test('live sandbox health via MCP + simulated tool call',{
  skip:process.platform==='win32'&&process.env.RELAY_TEST_WSL==='1'?false:'Requires Windows with a prepared WSL sandbox and RELAY_TEST_WSL=1'
 },async()=>{
  const h=await call('health',{provider:'sim'});assert.ok(h.providers[0].ok);assert.ok(h.sandbox?.loopback_only&&h.sandbox?.clean,'WSL unavailable');
  const j=await call('spawn',{...spec,role:'developer',tools:['filesystem','shell','testing'],bundle:'demo',workspace:'isolated-copy',classification:'approved-copy'});
  const result=await finish(j);
  const folder=path.join(data,'jobs',j.job_id);
  const verified=(name,digest)=>{
   const raw=fs.readFileSync(path.join(folder,name));
   assert.equal(createHash('sha256').update(raw).digest('hex'),digest);
   return raw.toString('utf8')
  };
  const tests=verified('tests.json',result.tests_sha256);
  assert.equal(JSON.parse(tests)[0].code,0);
  assert.match(tests,/42\\noffline/);
  assert.match(verified('changes.patch',result.patch_sha256),/\+count=2/);
  assert.equal(fs.readFileSync(path.join(inbox,'sample.ini'),'utf8'),'count=1\n');
  assert.equal(fs.readFileSync(path.join(folder,'files','sample.ini'),'utf8'),'count=2\n');
  fs.writeFileSync(path.join(folder,'files','sample.ini'),'tampered');
  await call('message',{job_id:j.job_id,message:'continue'},true)
 });
 await t.test('running cancellation',async()=>{
  delayed=true;const j=await call('spawn',spec);await call('cancel',{job_id:j.job_id});
  assert.equal((await call('status',{job_id:j.job_id})).status,'cancelled')
 })
 }finally{await client.close(); server.closeAllConnections();server.close();fs.rmSync(here,{force:true,recursive:true,maxRetries:3})}
});
