import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {Readable} from 'node:stream';
import {z} from 'zod';
import {blocks,contentHash,type Content} from '../permissions/file-content.js';
import {wslArgs,wslPath} from '../config/windows.js';
import {safeEnv} from '../gateway.js';
import {root} from '../config/paths.js';

export const renderSize=32*1024*1024;
const device=z.string().regex(/^[ A-Za-z0-9()._+\/-]{1,100}$/);
const mib=z.int().min(0).max(1048576);
const report=z.strictObject({
 mode:z.enum(['cpu','gpu','hybrid']).optional(),
 engine:z.enum(['CPU','CUDA','OPTIX']).optional(),device:device.optional(),
 progress:z.int().min(0).max(100).optional(),
 fallback:z.enum(['driver','vram','gpu','gpu_error']).optional(),
 telemetry:z.strictObject({gpu_name:device.optional(),vram_used_mib:mib.optional(),vram_total_mib:mib.optional(),
  vram_free_mib:mib.optional(),utilization:z.int().min(0).max(100).optional()}).optional()
});
export type Progress=z.infer<typeof report>;
const final=report.extend({done:z.literal(true),bytes:z.int().min(0).max(renderSize),
 sha256:z.string().regex(/^[a-f0-9]{64}$/)});
const failure=z.strictObject({done:z.literal(true),
 error:z.enum(['driver','image','blender','wsl','gpu','vram','busy','unavailable','scene','disk','timeout','render','output'])});
export class RenderFailed extends Error{}
export type RenderPlan={mode:'cpu'|'gpu'|'hybrid',backend:'auto'|'optix'|'cuda',image:string,image_revision:string,
 cpu_percent:number,memory_gib:number,vram_mib:number};
type Request=RenderPlan&({op:'probe'}|{op:'start',width:number,height:number,frame:number,samples:number});
type Result={report:Progress,data:Buffer,sha256:string};
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');

export function checkFrame(png:Buffer,width:number,height:number){
 const signature='89504e470d0a1a0a0000000d49484452';
 if(png.length<57||png.length>renderSize||png.subarray(0,16).toString('hex')!==signature||
   png.readUInt32BE(16)!==width||png.readUInt32BE(20)!==height||
   png.subarray(24,29).toString('hex')!=='0802000000'||png.subarray(-12).toString('hex')!=='0000000049454e44ae426082')
  throw new RenderFailed('output');
}

// The transport accepts bounded diagnostic records and one verified binary PNG.
// Never relay raw Blender output, paths, startup command lines or exception text.
export async function decodeFrame(stream:Readable,req:Request,notify:(event:Progress)=>void):Promise<Result>{
 let tail=Buffer.alloc(0),end:z.infer<typeof final>|undefined,bytes=0;
 const parts:Buffer[]=[];
 for await(const input of stream){
  let chunk:Buffer=Buffer.from(input);
  while(!end){
   const i=chunk.indexOf(10);
   if(tail.length+(i===-1?chunk.length:i)>2048)throw new RenderFailed('output');
   if(i<0){
    tail=Buffer.concat([tail,chunk]);chunk=Buffer.alloc(0);break;
   }
   const line=Buffer.concat([tail,chunk.subarray(0,i)]).toString();
   tail=Buffer.alloc(0);chunk=chunk.subarray(i+1);
   const row=JSON.parse(line);
   if(row.done){
    if(row.error)throw new RenderFailed(failure.parse(row).error);
    end=final.parse(row);
   }else notify(report.parse(row));
  }
  if(chunk.length){
   if(!end||(bytes+=chunk.length)>end.bytes)throw new RenderFailed('output');
   parts.push(chunk);
  }
 }
 if(!end||bytes!==end.bytes||!end.mode||!end.device||!end.engine||
    (end.mode==='cpu')!==(end.engine==='CPU')||
    (end.mode!==req.mode&&(!end.fallback||end.mode!=='cpu'))||
    (end.mode!=='cpu'&&req.backend!=='auto'&&end.engine.toLowerCase()!==req.backend))
  throw new RenderFailed('output');
 const data=Buffer.concat(parts);
 if(end.sha256!==sha(data)||req.op==='probe'&&data.length)throw new RenderFailed('output');
 if(req.op==='start')checkFrame(data,req.width,req.height);
 const {bytes:_,done:__,sha256,...fields}=end;
 return {data,sha256,report:fields};
}

export async function invokeRenderer(req:Request,scene:Content|undefined,signal:AbortSignal,
 notify:(event:Progress)=>void):Promise<Result>{
 if(process.platform!=='win32'||!process.env.SystemRoot)throw new RenderFailed('wsl');
 const env=safeEnv();
 const script=wslPath(path.join(root,'sandbox','render.py'),env);
 const exe=path.join(process.env.SystemRoot,'System32','wsl.exe');
 signal.throwIfAborted();
 const child=spawn(exe,[...wslArgs(),'--exec','/usr/bin/python3','-I','-B',script],
  {env,windowsHide:true,stdio:['pipe','pipe','ignore']});
 // EOF on stdin cancels the broker and stops its systemd unit. Leave this
 // pipe open even after the exact number of scene bytes has been written.
 let kill:NodeJS.Timeout|undefined;
 const stop=()=>{
  child.stdin.destroy();
  kill??=setTimeout(()=>child.kill(),9000).unref();
 };
 const timeout=setTimeout(stop,req.op==='probe'?55000:7330000);
 const closed=once(child,'close').then(([code])=>code===0,()=>false);
 signal.addEventListener('abort',stop,{once:true});
 child.stdin.on('error',()=>{});
 const send=async()=>{
  const write=async(buf:Buffer)=>{
   signal.throwIfAborted();
   if(child.stdin.destroyed)throw new RenderFailed('wsl');
   if(!child.stdin.write(buf))await once(child.stdin,'drain',{signal});
  };
  const header=scene?{...req,size:scene.length,sha256:contentHash(scene)}:req;
  await write(Buffer.from(JSON.stringify(header)+'\n'));
  if(scene){
   let size=0;
   const digest=createHash('sha256');
   for(const part of blocks(scene)){
    digest.update(part);size+=part.length;
    if(size>scene.length)throw new RenderFailed('scene');
    await write(part);
   }
   if(scene.length!==size||digest.digest('hex')!==contentHash(scene))throw new RenderFailed('scene');
  }
 };
 try{
  const sent=send().then(()=>true,()=>{stop();return false});
  const result=await decodeFrame(child.stdout,req,notify);
  if(!await closed||!await sent)throw new RenderFailed('wsl');
  signal.throwIfAborted();
  return result;
 }finally{
  clearTimeout(timeout);
  signal.removeEventListener('abort',stop);
  stop();
  await closed;
  clearTimeout(kill);
 }
}
