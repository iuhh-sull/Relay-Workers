import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {ubuntuPackage,pypiSpec,pypiLock} from '../../shared/images.js';
import {fail} from '../core/errors.js';
import {rehearsal} from '../core/variant.js';
import {wslArgs} from '../config/windows.js';
import {running} from '../orchestration/leases.js';
import {getLocal,setLocal} from '../permissions/live-tools.js';
import {transaction,type Store} from '../storage/database.js';
import {imageRequest,localImages,type ImageCatalog} from './images.js';

const name=z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
const operation=z.string().trim().min(1).max(128);
const write={name,operation_id:operation.optional(),expected_revision:z.string().regex(/^(?:image\.[a-zA-Z0-9_-]{1,64})?$/).optional()};
const build={...write,offline:z.boolean().default(false),cli:z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,4}$/).optional()};
export const imageAdminRequest=z.discriminatedUnion('op',[
 z.strictObject({op:z.literal('list')}),
 z.strictObject({op:z.literal('check')}),
 z.strictObject({op:z.literal('status'),operation_id:operation,retry:z.boolean().default(false)}),
 z.strictObject({op:z.literal('ensure'),...build,from:name.optional(),from_revision:z.string().regex(/^image\.[a-zA-Z0-9_-]{1,64}$/).optional(),
  packages:z.array(z.string().regex(ubuntuPackage)).max(32).default([]),
  wheels:z.array(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/)).max(32).default([]),
  pypi:z.array(z.string().trim().toLowerCase().refine(s=>pypiSpec.test(s)||pypiLock.test(s))).max(16).default([]),
  package_managers:z.boolean().default(false),gpu_runtime:z.boolean().default(false),blender:z.boolean().default(false)}),
 z.strictObject({op:z.literal('update'),...build}),
 z.strictObject({op:z.literal('rollback'),...write})
]);
type Request=z.infer<typeof imageAdminRequest>;
type Change=Extract<Request,{name:string}>;
type Plan=Extract<z.infer<typeof imageRequest>,{op:'build'|'rollback'}>;
type Item=ImageCatalog['items'][number];
type Invoke=typeof localImages;
type Record={
 operation_id:string,request:Change,distro:string,owner:number,attempt:string,
 created:number,updated:number,phase:'catalog'|'resolving'|'building'|'rolling_back'|'ready',
 status:'running'|'completed'|'failed'|'interrupted',error_code?:string,
 plan?:Plan,revision?:string,image?:Item,reused?:boolean,previous?:string
};
const managers=['python3-pip','python3-venv','nodejs','npm'];
const again=new Set(['busy','unavailable','cache','probe','ubuntu','build','pypi','interrupted']);
const key=(s:Store,id:string)=>'image-admin:op:'+s.vault.digest(id);
const distro=(s:Store)=>s.vault.digest(JSON.stringify(wslArgs()));
const canonical=(s:string)=>s.split('==')[0].replace(/[-_.]+/g,'-');
const distinct=(items:string[])=>[...new Set(items)].sort();
class ImageError extends Error{}

function status(doc:Record){
 const {operation_id,status,phase,request:{name,op},revision,image,error_code,reused,created,updated}=doc;
 return {operation_id,op,name,status,phase,revision,image,reused,error_code,created,updated,
  retryable:!!error_code&&again.has(error_code),compute:revision?{image:name,revision}:undefined,
  ...(status==='running'?{poll:{op:'status',operation_id},retry_after_ms:2000}:{})};
}
function find(s:Store,id:string){
 const index=key(s,id),doc=getLocal<Record>(s,index);
 if(doc?.status==='running'&&(!running(doc.owner)||Date.now()-doc.updated>65*60_000)){
  doc.status='interrupted';doc.error_code='interrupted';doc.updated=Date.now();
  setLocal(s,index,doc);
 }
 return doc;
}
// Claims and results share the same encrypted journal. Never hold a SQLite
// writer lock over a WSL call or let a late process overwrite a newer attempt.
function save(doc:Record){
 return transaction(s=>{
  const index=key(s,doc.operation_id),prior=getLocal<Record>(s,index);
  if(prior?.attempt!==doc.attempt||prior.status!=='running'||doc.status==='running'&&doc.distro!==distro(s))
   throw new ImageError('interrupted');
  doc.updated=Date.now();
  setLocal(s,index,doc);
 });
}
async function catalog(invoke:Invoke,input:unknown):Promise<ImageCatalog>{
 const data=await invoke(input);
 if('error_code' in data)throw new ImageError(data.error_code);
 if(!data.available||!('recommended_cli' in data))throw new ImageError('missing');
 return data;
}

// Bare names reuse existing pins. A different explicit version or hash
// requires a fresh base, never a silent overwrite of an installed module.
function pythonDelta(q:Extract<Change,{op:'ensure'}>,source:Item,c:ImageCatalog){
 const installed=new Map(source.pypi.map(lock=>[canonical(lock),lock]));
 const builtin=new Map(source.wheels.map(w=>[canonical(w),w]));
 const wheels=distinct(q.wheels).filter(w=>{
  if(!Object.hasOwn(c.wheels,w))throw new ImageError('wheel');
  if(installed.has(canonical(w)))throw new ImageError('conflict');
  builtin.set(canonical(w),w);
  return !source.wheels.includes(w);
 });
 const locked:string[]=[],missing:string[]=[];
 const seen=new Set<string>();
 for(const spec of distinct(q.pypi)){
  const module=canonical(spec),pin=installed.get(module),wheel=builtin.get(module);
  if(seen.has(module))throw new ImageError('conflict');
  seen.add(module);
  if(pin||wheel){
   const version=pin?pin.split('==')[1]:c.wheels[wheel!];
   const requested=spec.split('==')[1];
   if(requested&&requested!==version&&requested!==version.split(' ')[0])throw new ImageError('conflict');
  }else if(pypiLock.test(spec))locked.push(spec);
  else missing.push(spec);
 }
 if(q.offline&&missing.length)throw new ImageError('offline_pin_required');
 return {wheels,locked,missing};
}
async function prepare(doc:Record,invoke:Invoke){
 const q=doc.request,c=await catalog(invoke,{op:'list'});
 const current=c.items.find(item=>item.name===q.name);
 const expected_revision=current?.revision??'';
 if(q.expected_revision!==undefined&&q.expected_revision!==expected_revision)throw new ImageError('revision');
 const base={name:q.name,confirmed:true,expected_revision,operation_id:randomUUID()};
 if(q.op==='rollback'){
  if(!current?.previous)throw new ImageError('previous');
  doc.previous=current.previous;
  return imageRequest.parse({...base,op:'rollback'}) as Plan;
 }
 // 'from' seeds new images only. An existing image must retain all its
 // previously installed tools, even if the caller repeats the seed name.
 const source=current??(q.op==='ensure'&&c.items.find(i=>i.name===(q.from??'default')));
 if(!source)throw new ImageError('missing');
 if(q.op==='ensure'&&q.from_revision&&source.revision!==q.from_revision)throw new ImageError('revision');
 const cli=q.cli??(q.op==='update'?c.recommended_cli:source.cli);
 if(!c.versions.includes(cli))throw new ImageError('cli');
 const changes={...base,op:'build',from:source.name,from_revision:source.revision,
  cli,offline:q.offline,refresh_packages:q.op==='update'};
 if(q.op==='update')return imageRequest.parse(changes) as Plan;
 const packages=distinct([...q.packages,...(q.package_managers?managers:[]),...(q.blender?['blender-official']:[])])
  .filter(p=>p==='blender-official'?source.blender!==c.recommended_blender:
   !(source.installed_packages??source.packages).includes(p)&&!(source.package_managers&&managers.includes(p)));
 if(packages.length>32)throw new ImageError('package');
 const {wheels,locked,missing}=pythonDelta(q,source,c);
 if(current&&cli===current.cli&&!packages.length&&!wheels.length&&!locked.length&&!missing.length&&
    (!q.gpu_runtime||current.gpu_mounts)){
  doc.image=current;doc.revision=current.revision;doc.reused=true;
  return;
 }
 if(missing.length){
  doc.phase='resolving';save(doc);
  const {resolved}=await catalog(invoke,{op:'resolve',pypi:missing});
  if(!resolved||resolved.length!==missing.length)throw new ImageError('pypi');
  for(const [index,pin] of resolved.entries()){
   const spec=missing[index],version=spec.split('==')[1];
   if(!pypiLock.test(pin)||canonical(pin)!==canonical(spec)||version&&pin.split('==')[1].split(' ')[0]!==version)
    throw new ImageError('pypi');
   locked.push(pin);
  }
 }
 return imageRequest.parse({...changes,packages,wheels,pypi:locked}) as Plan;
}

async function perform(doc:Record,invoke:Invoke){
 try{
  doc.plan??=await prepare(doc,invoke);
  if(doc.plan){
   const plan=doc.plan;
   doc.phase=plan.op==='rollback'?'rolling_back':'building';
   // Persist the exact WSL operation UUID, source revision and SHA pins
   // before launching. A disconnected MCP client can replay this receipt.
   save(doc);
   const result=await catalog(invoke,plan).catch(error=>{
    // A helper with an incomplete on-disk receipt cannot verify whether
    // activation happened. Repeating this UUID will never resolve it.
    if(error instanceof ImageError&&error.message==='interrupted')throw new ImageError('check_catalog');
    throw error;
   });
   if(!result.applied_revision||doc.previous&&doc.previous!==result.applied_revision)
    throw new ImageError('unavailable');
   doc.revision=result.applied_revision;
   doc.image=result.items.find(i=>i.name===plan.name&&i.revision===doc.revision);
   doc.reused=false;
  }
  doc.status='completed';doc.phase='ready';
 }catch(error){
  doc.error_code=error instanceof ImageError?error.message:'unavailable';
  doc.status=['unavailable','interrupted','check_catalog'].includes(doc.error_code)?'interrupted':'failed';
 }
 save(doc);
}

function claim(s:Store,q:Change|Extract<Request,{op:'status'}>){
 let id=q.operation_id;
 const selection=q.op==='status'?undefined:'image-admin:last:'+s.vault.digest(q.name);
 if(!id&&selection){
  const last=getLocal<string>(s,selection);
  const prior=last&&find(s,last);
  // Coalesce an anonymous in-flight request. A lost reply must not make
  // a second anonymous rollback toggle the active image back again.
  if(prior&&prior.distro===distro(s)&&JSON.stringify(prior.request)===JSON.stringify(q)&&
     (prior.status==='running'||prior.status==='interrupted'||
       q.op!=='ensure'&&prior.status==='completed'&&Date.now()-prior.updated<300_000))id=last;
 }
 id??=randomUUID();
 let doc=find(s,id);
 if(q.op==='status'){
  if(!doc)fail('未找到此镜像操作，请检查 operation_id');
  if(!q.retry||!doc.error_code||!again.has(doc.error_code))return {doc,start:false};
  if(doc.distro!==distro(s))fail('WSL 发行版已变化，请切回原发行版后重试');
  // An explicit negative probe/install receipt predates activation. Only
  // then may a retry use a fresh inner UUID with the same revision guards.
  if(doc.plan&&['cache','probe','ubuntu','pypi'].includes(doc.error_code))
   doc.plan.operation_id=randomUUID();
  doc.attempt=randomUUID();doc.owner=process.pid;doc.updated=Date.now();
  doc.status='running';delete doc.error_code;
 }else{
  if(doc){
   if(JSON.stringify({...doc.request,operation_id:undefined})!==JSON.stringify({...q,operation_id:undefined}))
    fail('相同镜像操作编号的内容不一致');
   return {doc,start:false};
  }
  doc={operation_id:id,request:q,distro:distro(s),owner:process.pid,attempt:randomUUID(),
   created:Date.now(),updated:Date.now(),phase:'catalog',status:'running'};
  setLocal(s,selection!,id);
 }
 setLocal(s,key(s,id),doc);
 return {doc,start:true};
}

export function createImageAdmin(invoke:Invoke){
 return async (input:unknown)=>{
  const q=imageAdminRequest.parse(input);
  if(q.op==='list'||q.op==='check')return invoke(q);
  if(rehearsal)fail('本机演练不管理工具镜像');
  const {doc,start}=transaction(s=>claim(s,q));
  if(start){
   // Resolve quick catalog hits inline. Slow WSL calls keep running with
   // no dependency on the lifetime of the initiating MCP request.
   let timer:ReturnType<typeof setTimeout>|undefined;
   const done=perform(doc,invoke).catch(()=>{/* A stale owner cannot publish a result. */});
   try{await Promise.race([done,new Promise<void>(resolve=>{timer=setTimeout(resolve,1200)})])}
   finally{clearTimeout(timer)}
   return transaction(s=>status(find(s,doc.operation_id)??fail('镜像操作记录不可用')));
  }
  return status(doc);
 };
}
export const imageAdmin=createImageAdmin(localImages);
