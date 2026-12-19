import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {build} from 'esbuild';
import Ajv from 'ajv';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {testTemp} from '../temp.mjs';

async function start(t,full){
 const root=testTemp('mcp-contract-'),server=path.join(root,'server.mjs');
 const env={HOME:root,USERPROFILE:root,APPDATA:root,LOCALAPPDATA:root,PATH:process.env.PATH,
  RELAY_MCP_PROFILE:full?'full':'',HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1'};
 const client=new Client({name:'relay-contract',version:'1'});
 t.after(async()=>{await client.close();fs.rmSync(root,{recursive:true,force:true})});
 if(process.env.RELAY_TEST_PLUGIN)fs.copyFileSync(path.resolve(process.env.RELAY_TEST_PLUGIN,'server.mjs'),server);
 else await build({entryPoints:['src/main.ts'],outfile:server,format:'esm',target:'node24',platform:'node',packages:'external',bundle:true});
 fs.copyFileSync('test/fixtures/profiles.json',path.join(root,'profiles.json'));
 await client.connect(new StdioClientTransport({command:process.execPath,args:[server],cwd:root,env,stderr:'pipe'}));
 const {tools}=await client.listTools();
 const ajv=new Ajv({strict:false,validateFormats:false});
 const check=Object.fromEntries(tools.map(tool=>[tool.name,ajv.compile(tool.inputSchema)]));
 const valid=(name,args,ok=true)=>assert.equal(check[name](args),ok,name+' '+JSON.stringify(check[name].errors?.slice(0,6)));
 const call=async(name,args,fail=true)=>{
  const result=await client.callTool({name,arguments:args});
  assert.equal(!!result.isError,fail,name+' '+result.content[0].text.slice(0,120));
  return JSON.parse(result.content[0].text);
 };
 t.diagnostic(tools.length+' tools, '+Buffer.byteLength(JSON.stringify(tools))+' bytes, '+JSON.stringify(tools).length+' chars');
 return {tools,valid,call};
}

const job_id=randomUUID(),ref={job_id},write={expected_version:0,operation_id:randomUUID()};
const job={task:'sample',provider:'xingchi',approved_providers:['xingchi'],classification:'public'};
for(const full of [false,true])test((full?'完整':'默认')+'模式声明具体类型、分支条件和必填字段',async t=>{
 const {tools,valid,call}=await start(t,full);
 assert.equal(tools.length,full?40:12);
 for(const {name,inputSchema} of tools){
  assert.equal(inputSchema.type,'object');
  assert.equal(inputSchema.additionalProperties,false);
  for(const [key,field] of Object.entries(inputSchema.properties))
   assert.ok(field.type,name+'.'+key+' type missing');
 }
 valid('worker_run',{task:'sample'},false);
 valid('worker_run',{task:'sample',folder:'project'});
 valid('worker_run',{task:'sample',provider:'xingchi',folder:'project'});
 valid('worker_run',{task:'sample',inherit_from:job_id,persistent:{stages:['test']}});
 valid('worker_run',{task:'sample',bundle:'project',selected_files:['readme.md'],persistent:true});
 valid('worker_run',{task:'sample',provider:'xingchi',classification:'public'});
 valid('worker_run',{task:'sample',provider:'xingchi',classification:'approved-copy'},false);
 valid('worker_message',{...ref,message:'sample',delivery:'auto',operation_id:'one'});
 valid('worker_message',{...ref,message:'sample',delivery:'draft',operation_id:'one'},false);
 valid('worker_message',{...ref,message:'sample',delivery:'auto'});
 valid('worker_memory',{op:'list',job_id});
 valid('worker_memory',{job_id});
 valid('worker_memory',{op:'list'},false);
 valid('worker_memory',{op:'add',job_id,text:'sample',...write,expires_at:null});
 valid('worker_memory',{op:'add',job_id,text:'sample',...write,expected_version:4},false);
 const project={op:'project',task:'sample',...write};
 valid('worker_spawn',project,false);
 valid('worker_spawn',{...project,bundle:'test',approved_providers:['xingchi'],fallback:false});
 valid('worker_spawn',{...project,bundle:'test',fallback:true},false);
 valid('worker_spawn',{...job,...write});
 const enq=(args,ok=true)=>valid(full?'worker_enqueue':'worker_spawn',{...(!full?{op:'enqueue'}:{}),...write,...args},ok);
 enq({job});enq({...ref,message:'1'});enq({...ref,message:'1',priority:7},false);
 enq({job,message:'1'},false);enq({job,expected_version:2},false);
 const inspect=(args,ok=true)=>valid(full?'worker_review':'worker_inspect',{...(!full?{view:'review'}:{}),...ref,...args},ok);
 inspect({op:'get'},false);inspect({op:'get',event:1});inspect({op:'record'},false);inspect({op:'record',...write});
 const read=(args,ok=true)=>valid(full?'worker_result':'worker_inspect',{...(!full?{view:'result'}:{}),...ref,...args},ok);
 read({source:'previous',offset:120,limit:2000,reply:1});
 read({limit:2001},false);read({offset:-1},false);read({source:'all'},false);
 if(!full)valid('worker_inspect',{...ref,view:'status',offset:0},false);
 const queue=(args,ok=true)=>valid(full?'worker_queue':'worker_message',{...ref,...args},ok);
 queue({op:'list',offset:10,limit:2});queue({op:'receipt',operation_id:'op',offset:1},false);
 queue({op:'receipt'},false);queue({op:'receipt',operation_id:'op'});
 queue({op:'edit',...write},false);queue({op:'edit',message_id:job_id,message:'x',...write});
 const config=(params,ok=true)=>valid(full?'assistant_config':'worker_admin',full?params:{area:'config',params},ok);
 config({});config({op:'set',...write},false);config({op:'set',...write,unset:[]},false);
 config({op:'set',...write,values:{model:'tiny'}});
 const get=await call(full?'assistant_config':'worker_admin',full?{}:{area:'config',params:{}},false);
 assert.equal(get.assistant_id,'default');
 const images=full?'worker_images':'worker_admin';
 const imageArgs=params=>full?params:{area:'images',params};
 valid(images,imageArgs({op:'ensure',name:'dev',packages:['jq'],package_managers:true}));
 valid(images,imageArgs({op:'ensure',name:'dev',packages:['jq'],host_folder:'other'}),false);
 valid(images,imageArgs({op:'status'}),false);
 valid(images,imageArgs({op:'rollback',name:'dev'}));
 if(process.platform!=='win32'){
  const catalog=await call(images,imageArgs({op:'list'}),false);
  assert.equal(catalog.available,false);
  assert.deepEqual(catalog.items,[]);
 }
 const render={op:'list',job_id};
 valid(full?'worker_render':'worker_control',full?render:{op:'render',params:render});
 if(!full){
  valid('worker_control',{op:'recover',...ref,...write});
  valid('worker_control',{op:'pause',...ref},false);
  valid('worker_admin',{area:'permissions',params:{op:'approve'}},false);
  valid('worker_admin',{area:'permissions',params:{op:'request',...write}},false);
  valid('worker_admin',{area:'components',params:{action:'list'}});
  valid('worker_admin',{area:'create',params:{assistant_id:'test',...write,expected_version:2}},false);
  assert.equal((await call('worker_admin',{area:'permissions',params:{}},false)).assistant_id,'default');
 }
});
