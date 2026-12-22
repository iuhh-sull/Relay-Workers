import {get} from 'node:https';
import {createHash} from 'node:crypto';
import {isIP} from 'node:net';
import type {IncomingMessage} from 'node:http';
import {publicLookup} from './public-http.js';
import {privateTarget} from '../privacy.js';
import {packageHosts} from '../../shared/compute.js';

export const registryRoot='http://127.0.0.1:1039';
const maxMetadata=32*1024**2;
const maxArchive=2*1024**3;
const maxChunk=192*1024;
const hostPattern=/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
type Download={id:string,path:string,head?:boolean};
type Frame={id:string,status?:number,content_type?:string,length?:number,data?:string,end?:boolean};
type Headers=Record<string,string>;
type Open=(url:URL,headers:Headers,signal:AbortSignal)=>Promise<IncomingMessage>;

function allowed(raw:string,hosts:readonly string[]){
 // Match the literal authority before URL parsing. A registry request never
 // carries a password, custom port, nested URL, query, or client headers.
 if(raw.length>4096||!raw.startsWith('/')||/[\\\s?#\x00-\x1f\x7f]/.test(raw))return;
 const index=raw.indexOf('/',1);
 if(index<2)return;
 const host=raw.slice(1,index),path=raw.slice(index);
 if(host.length>253||!hosts.includes(host)||!hostPattern.test(host)||isIP(host))return;
 if(!/^\/[a-zA-Z0-9+~@%_.!$'(),=\/-]*$/.test(path)||/%(?![0-9a-f]{2})/i.test(path))return;
 let decoded:string;
 try{decoded=decodeURIComponent(path)}catch{return}
 if(/[\\\x00-\x1f\x7f]/.test(decoded)||/(^|\/)\.{1,2}(\/|$)/.test(decoded)||decoded.includes('://'))return;
 const url=new URL('https://'+host+path);
 if(url.hostname!==host||url.pathname!==path||privateTarget(url.href,true))return;
 // Only the Simple Repository API and actual files are needed by pip.
 if(host==='pypi.org'&&!/^\/simple\/[a-z0-9_.-]+\/?$/i.test(path))return;
 if(host==='files.pythonhosted.org'&&!path.startsWith('/packages/'))return;
 return url;
}
export const registryTarget=(raw:string,hosts:readonly string[]=packageHosts)=>allowed(raw,hosts);
const connect:Open=(url,headers,signal)=>new Promise((resolve,reject)=>{
 // DNS filtering happens at connection time. Do not use host credentials,
 // proxy settings, cookies, model dispatchers or cross-origin redirects.
 get(url,{agent:false,lookup:publicLookup(),headers,signal},resolve).once('error',reject);
});
function rewriteUrl(url:string,hosts:readonly string[]){
 if(!url.startsWith('https://'))return url;
 const [path,fragment]=url.slice(8).split('#');
 if(!allowed('/'+path,hosts))return url;
 return registryRoot+'/'+path+(fragment?'#'+fragment:'');
}
export function metadataFor(url:URL,data:Buffer,hosts:readonly string[],pin?:(url:string,digest?:string)=>void){
 const result=JSON.parse(data.toString('utf8'));
 if(url.hostname==='pypi.org'){
  if(!Array.isArray(result.files))throw Error('expected simple index');
  for(const file of result.files)if(typeof file?.url==='string'){
   const href=new URL(file.url,url).href;
   const hash=file.hashes?.sha256;
   pin?.(href.split('#')[0],typeof hash==='string'&&/^[a-f0-9]{64}$/.test(hash)?
    'sha256-'+Buffer.from(hash,'hex').toString('base64'):undefined);
   file.url=rewriteUrl(href,hosts);
  }
 }else if(url.hostname==='registry.npmjs.org'){
  const pack=(dist:any)=>{if(typeof dist?.tarball==='string'){
   pin?.(dist.tarball,typeof dist.integrity==='string'&&/^sha512-[a-zA-Z0-9+/]{86}==$/.test(dist.integrity)?
    dist.integrity:undefined);
   dist.tarball=rewriteUrl(dist.tarball,hosts);
  }};
  pack(result.dist);
  for(const item of Object.values<any>(result.versions??{}))pack(item?.dist);
 }else if(url.hostname==='index.crates.io'&&url.pathname==='/config.json'){
  result.dl=registryRoot+'/static.crates.io/crates/{crate}/{crate}-{version}.crate';
  delete result.api;
 }
 return Buffer.from(JSON.stringify(result));
}
type Send=(frame:Frame)=>Promise<void>;
// One ID per download, independent of the Responses queues and PTY receipts.
// Backpressure is applied on the shared pipe, with bounded concurrent reads.
// Only reuse immutable archives matching a fresh public registry digest.
// Never share a writable installation, metadata response or caller headers.
const archives=new Map<string,Buffer>();
const archiveKey=(scope:string,href:string,pin:string)=>createHash('sha256').update(JSON.stringify([scope,href,pin])).digest('hex');
function matches(data:Buffer,pin:string){
 const [algorithm,digest]=pin.split('-');
 return createHash(algorithm).update(data).digest('base64')===digest;
}
export class PackageDownloads{
 private scope='';
 private pins=new Map<string,string>();
 cachePackages(key:string,revision:string){
  this.scope=JSON.stringify([key,revision]);
  this.pins.clear();
 }
 private readonly pending=new Map<string,AbortController>();
 private closed=false;
 private readonly hosts:string[];
 constructor(hosts:string[]|undefined,private authorized:()=>boolean,private send:Send,private open:Open=connect){
  this.hosts=[...new Set(hosts??packageHosts)];
 }
 close(){
  this.closed=true;
  for(const op of this.pending.values())op.abort();
  this.pending.clear();
 }
 async handle(input:unknown){
  if(!input||typeof input!=='object'||this.closed)return;
  const {id,path,head}=input as Download;
  if(typeof id!=='string'||!/^[a-f0-9]{32}$/.test(id))return;
  if((input as any).cancel===true){this.pending.get(id)?.abort();return}
  if(this.pending.has(id))return;
  const end=(status:number)=>this.send({id,status,end:true});
  if(this.pending.size>=8)return end(429);
  const url=typeof path==='string'&&allowed(path,this.hosts);
  if(!url||head!==undefined&&typeof head!=='boolean'||!this.authorized())return end(403);
  const controller=new AbortController();
  this.pending.set(id,controller);
  const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(300000)]);
  let source:IncomingMessage|undefined;
  try{
   const pip=url.hostname==='pypi.org',npm=url.hostname==='registry.npmjs.org'&&!url.pathname.endsWith('.tgz');
   const metadata=pip||npm||url.hostname==='index.crates.io'&&url.pathname==='/config.json';
   const accept=pip?'application/vnd.pypi.simple.v1+json':npm?'application/vnd.npm.install-v1+json':'*/*';
   const pin=!metadata&&this.scope?this.pins.get(url.href):undefined;
   const key=pin?archiveKey(this.scope,url.href,pin):undefined;
   const hit=key&&archives.get(key);
   if(hit&&pin&&matches(hit,pin)){
    await this.send({id,status:200,content_type:'application/octet-stream',length:hit.length});
    if(!head)for(let i=0;i<hit.length;i+=maxChunk){
     signal.throwIfAborted();
     if(!this.authorized())return await end(403);
     await this.send({id,data:hit.subarray(i,i+maxChunk).toString('base64')});
    }
    return await this.send({id,end:true});
   }
   source=await this.open(url,{'User-Agent':'Relay-Workers-package-client','Accept':accept,'Accept-Encoding':'identity'},signal);
   if(source.statusCode!==200)return await end(source.statusCode===404?404:502);
   if(source.headers['content-encoding']&&source.headers['content-encoding']!=='identity')return await end(502);
   const length=source.headers['content-length']===undefined?undefined:Number(source.headers['content-length']);
   const limit=metadata?maxMetadata:maxArchive;
   if(length!==undefined&&(!Number.isSafeInteger(length)||length<0||length>limit))return await end(413);
   const content_type=pip?'application/vnd.pypi.simple.v1+json':metadata?'application/json':'application/octet-stream';
   const emit=async(part:Buffer)=>{
    for(let offset=0;offset<part.length;offset+=maxChunk){
     signal.throwIfAborted();
     await this.send({id,data:part.subarray(offset,offset+maxChunk).toString('base64')});
    }
   };
   let total=0,check=0;
   const parts:Buffer[]=[];
   if(!this.authorized())return await end(403);
   if(!metadata){
    await this.send({id,status:200,content_type,length});
    if(head)return await this.send({id,end:true});
   }
   for await(const chunk of source){
    signal.throwIfAborted();
    total+=chunk.length;
    if(total>limit||length!==undefined&&total>length)throw Error('download size');
    if(Date.now()>=check){
     if(!this.authorized())throw Error('access revoked');
     check=Date.now()+1000;
    }
    if(metadata||key&&length&&length<=2*1024**2)parts.push(chunk);
    if(!metadata)await emit(chunk);
   }
   if(length!==undefined&&total!==length)throw Error('incomplete download');
   if(metadata){
    const data=metadataFor(url,Buffer.concat(parts,total),this.hosts,(href,digest)=>{
     if(!this.scope||href.length>4096)return;
     // Capacity limits new entries, never replacement or withdrawal of a digest.
     if(!digest){this.pins.delete(href);return}
     if(this.pins.size>=2048&&!this.pins.has(href))return;
     if(pip?href.startsWith('https://files.pythonhosted.org/packages/'):href.startsWith('https://registry.npmjs.org/'))
      this.pins.set(href,digest);
    });
    await this.send({id,status:200,content_type,length:data.length});
    if(!head)await emit(data);
   }
   if(key&&pin&&parts.length&&this.authorized()){
    const archive=Buffer.concat(parts,total);
    if(matches(archive,pin)){
     if(archives.size>=16)archives.delete(archives.keys().next().value!);
     archives.set(key,archive);
    }
   }
   await this.send({id,end:true});
  }catch{
   if(!this.closed&&!controller.signal.aborted)await end(signal.aborted?504:502);
  }finally{
   source?.destroy();
   this.pending.delete(id);
  }
 }
}
