import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,existsSync} from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {after} from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

export const plugin=path.resolve(process.env.RELAY_TEST_PLUGIN??'dist/relay-workers');
// Per-test after hooks run in registration order. Windows keeps a child
// process's working directory locked until the desk and clients have closed.
const homes=new Set();
after(()=>{
 for(const dir of homes)rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
 homes.clear();
});
export async function until(check,timeout=9000){
 const start=Date.now();
 while(Date.now()-start<timeout){
  const value=await check();
  if(value)return value;
  await delay(65);
 }
 throw Error('等待本地状态超时');
}
export function temporaryRoot(parent,prefix){
 const dir=mkdtempSync(path.join(parent,prefix));
 homes.add(dir);
 return dir;
}
export function sandbox(t){
 const root=temporaryRoot(import.meta.dirname,'试用 目录-');
 const env={PATH:process.env.PATH,TMPDIR:root,HOME:root,USERPROFILE:root,LOCALAPPDATA:root};
 if(process.platform==='win32')Object.assign(env,{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR});
 return {root,env};
}
export async function browserAPI(base){
 // CLI tests can block this event loop longer than the desk's keep-alive.
 // Use a fresh connection instead of replaying a failed POST.
 const home=await fetch(base,{headers:{connection:'close'}});
 assert.equal(home.status,200);
 const cookie=home.headers.get('set-cookie').split(';')[0];
 assert.match(await home.text(),/助手工作台/);
 const post=async(endpoint,body={},status=200)=>{
  const res=await fetch(base+endpoint,{method:'POST',body:JSON.stringify(body),signal:AbortSignal.timeout(15000),
   headers:{'Content-Type':'application/json',origin:new URL(base).origin,cookie,connection:'close'}});
  if(res.headers.get('content-type')==='application/octet-stream'){
   assert.equal(res.status,status);
   assert.match(res.headers.get('content-disposition'),/^attachment;/);
   return Buffer.from(await res.arrayBuffer());
  }
  const data=await res.json();
  assert.equal(res.status,status,endpoint+' '+(body.action??'')+' '+(data?.error??''));
  return data;
 };
 return {post,base};
}
export async function desk(t,{root,env},demo=true,viaPanel=false,deskArgs=[]){
 const server=path.join(plugin,demo?'demo.mjs':'server.mjs');
 const state=path.join(root,demo?'CodexWorkersV2-Demo':'CodexWorkersV2');
 const marker=path.join(state,'desk.json');
 const fresh=!existsSync(marker);
 let child,base,stderr='';
 const stop=async()=>{
  if(child&&child.exitCode===null&&child.signalCode===null){
   const end=once(child,'exit');child.kill();await end;
  }else if(!child&&viaPanel&&fresh){
   // The independent desk can become ready after the launcher has
   // reported a timeout. A missing receipt is not proof of an exit.
   if(!base)await until(()=>existsSync(marker),30000);
   if(!existsSync(marker))return;
   const d=JSON.parse(readFileSync(marker,'utf8'));
   assert.equal(path.resolve(d.entry),path.resolve(server));
   const url='http://127.0.0.1:'+d.port+'/w/'+d.instance+'/';
   if(base)assert.equal(base,url);
   const {post}=await browserAPI(url);
   await post('shutdown');
   // On Windows the working directory can remain locked briefly after
   // the desk removes its marker. Signal 0 only checks process existence.
   assert.ok(Number.isSafeInteger(d.pid)&&d.pid>0&&d.pid!==process.pid);
   await until(()=>{
    if(existsSync(marker))return false;
    if(process.platform!=='win32')return true;
    try{process.kill(d.pid,0);return false}
    catch(error){if(error.code==='ESRCH')return true;throw error}
   });
  }
 };
 t.after(stop);
 if(viaPanel){
  base=execFileSync(process.execPath,[server,'panel'],{env,cwd:root,encoding:'utf8',timeout:30000}).trim();
  assert.match(base,/^http:\/\/127\.0\.0\.1:\d+\/w\/[a-f0-9-]{36}\/$/);
 }else{
  child=spawn(process.execPath,[...deskArgs,server,'desk'],{env,cwd:root,stdio:['ignore','ignore','pipe']});
  child.stderr.on('data',b=>{stderr+=b.toString().slice(-300)});
 }
 const data=await until(()=>{
  if(child&&(child.exitCode!==null||child.signalCode!==null))throw Error('未启动 '+stderr.slice(-500));
  if(!existsSync(marker))return;
  const d=JSON.parse(readFileSync(marker,'utf8'));
  if(!child||d.pid===child.pid)return d;
 },30000);
 const actual='http://127.0.0.1:'+data.port+'/w/'+data.instance+'/';
 if(base)assert.equal(base,actual);
 return {server,state,stop,...await browserAPI(actual)};
}
export async function mcp(t,{root,env},server){
 const client=new Client({name:'local-demo',version:'1.0'});
 const transport=new StdioClientTransport({command:process.execPath,args:[server],env:{...env,RELAY_MCP_PROFILE:'full'},cwd:root,stderr:'pipe'});
 await client.connect(transport);
 t.after(async()=>{await client.close()});
 return async(name,args={},expectedError=false)=>{
  const result=await client.callTool({name,arguments:args});
  const text=result.content[0].text;
  if(expectedError){assert.equal(result.isError,true,name);return text}
  assert.ok(!result.isError,name+' '+text.slice(0,240));
  return JSON.parse(text);
 };
}
