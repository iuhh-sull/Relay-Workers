// Opt-in: node test/qa/scan-scale.mjs [100|1000|10000]. Timings cover the
// scan only. File generation, validation and worker startup are excluded.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {setImmediate as tick} from 'node:timers/promises';
import {Worker,isMainThread,workerData} from 'node:worker_threads';
import {fixture} from './fixture.mjs';

const MiB=1024*1024;
function verify(api,{folder,id,expected,base,phase,count,dirs}){
 const gitFastScan=phase==='git'||phase==='edited';
 const start=performance.now();
 const s=api.readProjectSource(folder,{expectedIdentity:id,capacity:api.largeCapacity,
  excludePrivate:true,baseHashes:base,gitFastScan});
 const ms=Math.round(performance.now()-start);
 assert.equal(s.files.size,expected.size,phase);
 let bytes=0,smallStreams=0;
 for(const [file,entry] of expected){
  const value=s.files.get(file);
  assert.equal(value?.length,entry.length,file);
  assert.equal(api.contentHash(value),entry.sha256,file);
  if(!Buffer.isBuffer(value)&&value.length<8*MiB)smallStreams++;
  bytes+=value.length;
 }
 assert.equal(s.bytes,bytes);
 assert.equal(s.stats.scan_mode,gitFastScan?'git':'walk');
 if(phase==='cold'){
  assert.equal(s.stats.read_bytes,bytes);
  if(count===10000)assert.ok(bytes>64*MiB&&smallStreams>0);
 }else{
  assert.ok(s.stats.meta_hits>0,'persistent metadata cache not reused');
  assert.ok(s.stats.read_bytes<bytes,'unexpected full content reread');
 }
 if(expected.size<count){
  assert.equal(s.restricted_count,1);
  assert.equal(s.restricted[0].reason,'credentials');
 }
 console.log(JSON.stringify({phase,count,dirs,ms,accepted:s.files.size,bytes,smallStreams,...s.stats}));
 return s.files;
}

async function exercise(count,folder,f){
 const dirs=Math.min(count,320),assets=count===10000?17:0;
 const expected=new Map(),stamp=Math.floor(Date.now()/1000)-30.125;
 const file=i=>'d'+String(i%dirs).padStart(3,'0')+'/item'+i+'.ts';
 const body=(i,v)=>Buffer.from('export const item'+i+' = '+v+';\n');
 function save(name,data,atomic=false){
  const target=path.join(folder,name),temp=atomic?target+'.tmp':target;
  fs.writeFileSync(temp,data);
  fs.utimesSync(temp,stamp,stamp);
  if(atomic)fs.renameSync(temp,target);
  expected.set(name,{length:data.length,sha256:createHash('sha256').update(data).digest('hex')});
 }
 // Keep all files untracked. Never read global Git settings, invoke hooks or commit.
 const env={GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null'};
 for(const k of ['PATH','SystemRoot','WINDIR'])if(process.env[k])env[k]=process.env[k];
 execFileSync('git',['init','--quiet','--template='],{cwd:folder,env,windowsHide:true});
 for(let i=0;i<dirs;i++)fs.mkdirSync(path.dirname(path.join(folder,file(i))));
 for(let i=0;i<count-assets;i++)save(file(i),body(i,0));
 // 16 x 4 MiB plus source files cross the resident threshold. The last
 // 8 MiB asset uses the independent large-file streaming path.
 for(let i=0;i<assets;i++){
  const data=Buffer.alloc((i===16?8:4)*MiB);
  data[0]=i;
  save('asset'+String(i).padStart(2,'0')+'.bin',data);
 }
 const {api}=f;
 api.store();
 const {id}=api.projectDirectory(folder);
 const opts={folder,id,count,dirs,expected};
 verify(api,{...opts,phase:'cold'});
 await tick(); // Let watch-backed entries become reusable.
 const base=new Map(expected);
 verify(api,{...opts,phase:'warm',base});
 const warm=verify(api,{...opts,phase:'git',base});
 // Same byte length and mtime, different file identity. Exercise both ends
 // of the directory list, including directories beyond the watch limit.
 for(const i of [0,dirs-1])for(let v=1;v<=5;v++)save(file(i),body(i,v),true);
 assert.throws(()=>warm.get(file(0)).validate(),/变化/);
 save(file(1),Buffer.from('password="fixture"'),true);
 expected.delete(file(1));
 fs.unlinkSync(path.join(folder,file(2)));
 expected.delete(file(2));
 save(file(count+1),body(count+1,1));
 fs.renameSync(path.join(folder,file(3)),path.join(folder,'renamed.ts'));
 expected.set('renamed.ts',expected.get(file(3)));
 expected.delete(file(3));
 if(assets){
  const data=Buffer.alloc(8*MiB);
  data[0]=16;
  data[data.length-1]=1;
  save('asset16.bin',data,true);
 }
 await tick();
 verify(api,{...opts,phase:'edited',base});
 api.closeStorage();
 // The fresh worker has neither shared JS caches nor live fs.watch handles.
 const worker=new Worker(new URL(import.meta.url),{workerData:{...opts,url:f.url,phase:'restart',base:expected}});
 const [exit]=await once(worker,'exit');
 assert.equal(exit,0);
}

if(isMainThread){
 const sizes=[100,1000,10000],requested=process.argv.slice(2).map(Number);
 assert.ok(requested.length<=1&&requested.every(n=>sizes.includes(n)),'expected 100, 1000 or 10000');
 const temp=tmpdir();
 const f=await fixture(`
  export {readProjectSource,projectDirectory} from './src/permissions/project-source.ts';
  export {contentHash} from './src/permissions/file-content.ts';
  export {largeCapacity} from './shared/project-capacity.ts';
 `);
 try{
  for(const count of requested.length?requested:sizes){
   const folder=fs.mkdtempSync(path.join(temp,'relay-scale-'));
   try{await exercise(count,folder,f)}
   finally{fs.rmSync(folder,{recursive:true,force:true,maxRetries:5})}
  }
 }finally{f.close()}
}else{
 globalThis.fetch=async()=>{throw Error('offline only')};
 const api=await import(workerData.url);
 try{api.store();verify(api,workerData)}
 finally{api.closeStorage()}
}
