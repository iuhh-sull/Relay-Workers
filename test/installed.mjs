import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'node:path';
import fs from 'node:fs';
const home=process.env.CODEX_HOME||path.join(process.env.USERPROFILE,'.codex');
const root=path.join(home,'plugins/cache/relay-local/relay-workers/1.1.0');
const command=JSON.parse(fs.readFileSync(path.join(root,'.mcp.json'))).mcpServers['relay-workers'];
const c=new Client({name:'local-acceptance',version:'1'});
const t=new StdioClientTransport({command:command.command,args:command.args,cwd:root,env:Object.fromEntries(['SystemRoot','WINDIR','PATH','Path','TEMP','TMP','USERPROFILE','ProgramFiles','COMSPEC','APPDATA','LOCALAPPDATA','PATHEXT'].map(k=>[k,process.env[k]]).filter(p=>p[1]))});
await c.connect(t);
try{
 const call=async(name,args={})=>{
   const r=await c.callTool({name:'worker_'+name,arguments:args},undefined,{timeout:90000});
   if(r.isError)throw Error(r.content[0].text);
   return JSON.parse(r.content[0].text)
 };
 console.log('tools',(await c.listTools()).tools.length);
 const mode=process.argv[2];
 if(mode==='check-job'){
  const q={job_id:process.argv[3]};const r=await call('result',q);
  console.log(JSON.stringify({status:r.status,ready:r.ready,reply:r.reply,usage:r.usage,error:r.error,history:r.activity,answer:r.result?.answer?.slice(0,700),exitOK:r.result?.verified_exit_zero,exportError:r.result?.export_error,files:r.result?.artifacts?.map(x=>[x.file,x.bytes])}));
  if(r.result?.folder&&fs.existsSync(path.join(r.result.folder,'files','proof.txt')))console.log('verified42',fs.readFileSync(path.join(r.result.folder,'files','proof.txt'),'utf8')==='42\n')
 }else if(mode==='wait'){
  const jobs=process.argv.slice(3);
  const v=await call('wait_any',{job_ids:jobs,seconds:55});
  console.log(v.job_id,v.status,v.timed_out?'wait_elapsed':'changed',v.reply);
 }else if(mode==='panel'){
  console.log((await call('panel',process.argv[3]?{job_id:process.argv[3]}:{})).url)
 }else if(mode==='health'){
  const r=await call('health');
  console.log('catalog',r.providers.map(p=>[p.id,p.ok,p.error??p.models?.map(x=>x.id)]));
  console.log('sandbox',r.sandbox.ok,r.sandbox.clean,r.sandbox.loopback_only,r.sandbox.available);
  if(!r.sandbox.ok||r.providers.some(p=>!p.ok))process.exitCode=1
 }else if(mode==='demo'){
  const id=process.argv[3]||'xingchi';
  const task='做一次公开的隔离环境验收。请用 box 的 run 在 /work 运行 Python，计算 6 乘 7，将十进制答案加换行写入 proof.txt，再读取文件验证。最后简述结果和验证依据。仅使用合成数字，不要联网或使用其他代理。';
  const r=await call('spawn',{task,provider:id,approved_providers:[id],classification:'public',workspace:'isolated-copy',role:'tester',tools:['filesystem','python'],effort:'low'});
  console.log(r.job_id,r.status,'terminal',r.window_requested,r.panel)
 }else if(mode==='show'){
  const r=await call('message',{job_id:process.argv[3],message:'完成后请在最终回答中写出计算结果和生成的文件名。',open_window:true});console.log('window_requested',r.window_requested)
 }else if(mode==='status'){
  const r=await call('status',{job_id:process.argv[3]});
  console.log(r.status,r.usage,r.error??'', 'ready',r.terminal_ready??'-')
 }
}finally{await c.close()}
