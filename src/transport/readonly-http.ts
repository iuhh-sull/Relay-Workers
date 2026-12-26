import {request as httpsRequest} from 'node:https';
import {isIP} from 'node:net';
import type {IncomingMessage} from 'node:http';
import type {LookupAddress,LookupAllOptions} from 'node:dns';
import {hasCredential,privateTarget} from '../privacy.js';
import {strictResolvePublic} from './public-http.js';

export const readonlyHttpDefaultMaxBytes=4*1024*1024;
export const readonlyHttpDefaultMaxRedirects=3;
const maxChunk=192*1024;
const hostPattern=/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const reservedSuffix=/(^|\.)(?:local|localhost|internal|home|lan|arpa|test|invalid|onion)$/;
const allowedRequestHeaders=new Set(['accept','accept-language','if-none-match','if-modified-since']);
const redirectStatuses=new Set([301,302,303,307,308]);

export interface ReadonlyHttpRequest {
 id:string;
 method?:string;
 path:string;
 headers?:Record<string,string>;
 has_body?:boolean;
 cancel?:boolean;
}

export interface ReadonlyHttpFrame {
 id:string;
 status?:number;
 content_type?:string;
 length?:number;
 source_host?:string;
 untrusted?:true;
 data?:string;
 end?:boolean;
}

export interface ReadonlyHttpAuditEvent {
 id:string;
 at:number;
 method:string;
 host:string;
 path_prefix:string;
 status:number;
 bytes:number;
 duration_ms:number;
 redirect_hops:number;
 content_type?:string;
 decision:'allow'|'deny'|'error';
 deny_reason?:string;
}

export type ReadonlyHttpSend=(frame:ReadonlyHttpFrame)=>Promise<void>;
export type ReadonlyHttpResolver=(host:string,options:LookupAllOptions,cb:(error:NodeJS.ErrnoException|null,addresses:LookupAddress[])=>void)=>void;
export interface ReadonlyHttpOpenArgs {
 url:URL;
 method:'GET'|'HEAD';
 pinned:LookupAddress;
 headers:Record<string,string>;
 signal:AbortSignal;
 connectTimeoutMs:number;
}
export type ReadonlyHttpOpener=(args:ReadonlyHttpOpenArgs)=>Promise<IncomingMessage>;

export interface ReadonlyHttpOptions {
 maxBytes?:number;
 maxRedirects?:number;
 maxConcurrent?:number;
 maxPerMinute?:number;
 connectTimeoutMs?:number;
 totalTimeoutMs?:number;
 resolve?:ReadonlyHttpResolver;
 open?:ReadonlyHttpOpener;
 now?:()=>number;
 onAudit?:(event:ReadonlyHttpAuditEvent)=>void;
}

export function normalizeAllowedHosts(hosts?:readonly string[]):string[]{
 if(!hosts?.length)return [];
 const out=new Set<string>();
 for(const item of hosts){
  if(typeof item!=='string')continue;
  const host=item.trim().toLowerCase();
  if(!host||host.length>253||isIP(host)||!hostPattern.test(host)||reservedSuffix.test(host))continue;
  out.add(host);
 }
 return [...out];
}

export function parseReadonlyTarget(raw:string,hosts:readonly string[]):{ok:true,url:URL,host:string,pathPrefix:string}|{ok:false,host:string,pathPrefix:string,deny_reason:string}{
 if(!hosts.length)return {ok:false,host:'',pathPrefix:'',deny_reason:'proxy_disabled'};
 if(typeof raw!=='string'||raw.length<4||raw.length>4096||!raw.startsWith('/')||/[\\\s#\x00-\x1f\x7f]/.test(raw))
  return {ok:false,host:'',pathPrefix:'',deny_reason:'invalid_target'};
 const slash=raw.indexOf('/',1);
 if(slash<2)return {ok:false,host:'',pathPrefix:'',deny_reason:'invalid_target'};
 const host=raw.slice(1,slash).toLowerCase();
 const rest=raw.slice(slash);
 const qIdx=rest.indexOf('?');
 const pathname=qIdx===-1?rest:rest.slice(0,qIdx);
 const query=qIdx===-1?'':rest.slice(qIdx);
 const pathPrefix=pathname.slice(0,128);
 if(host.length>253||isIP(host)||!hostPattern.test(host)||reservedSuffix.test(host)||!hosts.includes(host))
  return {ok:false,host,pathPrefix,deny_reason:'host_not_allowed'};
 if(!/^\/[a-zA-Z0-9+~@%_.!$'(),:;=\/-]*$/.test(pathname)||/%(?![0-9a-f]{2})/i.test(pathname))
  return {ok:false,host,pathPrefix,deny_reason:'invalid_path'};
 if(query&&(!/^\?[a-zA-Z0-9+~@%_.!$'(),:;=\/&\[\]-]*$/.test(query)||/%(?![0-9a-f]{2})/i.test(query)))
  return {ok:false,host,pathPrefix,deny_reason:'invalid_query'};
 let decodedPath:string;
 let decodedQuery='';
 try{
  decodedPath=decodeURIComponent(pathname);
  if(query)decodedQuery=decodeURIComponent(query);
 }catch{return {ok:false,host,pathPrefix,deny_reason:'invalid_encoding'}}
 if(/[\\\x00-\x1f\x7f]/.test(decodedPath)||/(^|\/)\.{1,2}(\/|$)/.test(decodedPath)||decodedPath.includes('://'))
  return {ok:false,host,pathPrefix,deny_reason:'unsafe_path'};
 if(/[\x00-\x1f\x7f]/.test(decodedQuery))
  return {ok:false,host,pathPrefix,deny_reason:'unsafe_query'};
 let url:URL;
 try{url=new URL('https://'+host+pathname+query)}catch{return {ok:false,host,pathPrefix,deny_reason:'invalid_url'}}
 if(url.protocol!=='https:'||url.port!==''||url.username!==''||url.password!==''||url.hostname!==host||url.pathname!==pathname)
  return {ok:false,host,pathPrefix,deny_reason:'invalid_url'};
 if(privateTarget(url.href,true))
  return {ok:false,host,pathPrefix,deny_reason:'private_target'};
 if(hasCredential(decodedPath)||decodedQuery&&hasCredential(decodedQuery))
  return {ok:false,host,pathPrefix,deny_reason:'credential_in_url'};
 return {ok:true,url,host,pathPrefix};
}

export function sanitizeRequestHeaders(raw?:Record<string,string>):Record<string,string>{
 const clean:Record<string,string>={
  'User-Agent':'Relay-Workers-readonly-http',
  'Accept':'text/plain, text/markdown, text/html, application/json, application/xml, application/yaml;q=0.9',
  'Accept-Encoding':'identity'
 };
 if(!raw||typeof raw!=='object')return clean;
 for(const [k,v] of Object.entries(raw)){
  const key=k.toLowerCase().trim();
  if(!allowedRequestHeaders.has(key))continue;
  if(typeof v!=='string')continue;
  const val=v.trim();
  if(!val||val.length>256||/[\r\n\x00]/.test(val)||hasCredential(val))continue;
  const canonical=key==='accept'?'Accept':key==='accept-language'?'Accept-Language':
   key==='if-none-match'?'If-None-Match':'If-Modified-Since';
  clean[canonical]=val;
 }
 return clean;
}

export function isAllowedContentType(raw?:string):boolean{
 if(typeof raw!=='string'||!raw.trim())return false;
 const mime=raw.split(';',1)[0].trim().toLowerCase();
 if(!mime)return false;
 if(mime.startsWith('text/'))return true;
 if(['application/json','application/xml','application/yaml','application/x-yaml','application/toml','application/javascript','application/ecmascript'].includes(mime))
  return true;
 if(/^application\/[a-z0-9.+-]+\+(?:json|xml)$/.test(mime))return true;
 return false;
}

export function looksLikeBinaryMagic(buf:Buffer):boolean{
 if(!buf.length)return false;
 const b0=buf[0],b1=buf[1],b2=buf[2],b3=buf[3];
 // ELF, PE/MZ, ZIP/JAR, GZIP, PNG, JPEG, PDF, Mach-O, WASM
 if(buf.length>=4){
  if(b0===0x7f&&b1===0x45&&b2===0x4c&&b3===0x46)return true;
  if(b0===0x50&&b1===0x4b&&(b2===0x03&&b3===0x04||b2===0x05&&b3===0x06))return true;
  if(b0===0x89&&b1===0x50&&b2===0x4e&&b3===0x47)return true;
  if(b0===0x25&&b1===0x50&&b2===0x44&&b3===0x46)return true;
  if(b0===0x00&&b1===0x61&&b2===0x73&&b3===0x6d)return true;
  if((b0===0xfe&&b1===0xed&&b2===0xfa&&(b3===0xce||b3===0xcf))||
     ((b0===0xce||b0===0xcf)&&b1===0xfa&&b2===0xed&&b3===0xfe))return true;
 }
 if(buf.length>=3&&b0===0xff&&b1===0xd8&&b2===0xff)return true;
 if(buf.length>=2&&(b0===0x1f&&b1===0x8b||b0===0x4d&&b1===0x5a))return true;
 const limit=Math.min(buf.length,512);
 for(let i=0;i<limit;i++)if(buf[i]===0x00)return true;
 return false;
}

const defaultOpen:ReadonlyHttpOpener=({url,method,pinned,headers,signal,connectTimeoutMs})=>new Promise((resolve,reject)=>{
 const req=httpsRequest({
  host:pinned.address,
  port:443,
  family:pinned.family,
  path:url.pathname+url.search,
  method,
  servername:url.hostname,
  headers:{...headers,Host:url.hostname},
  agent:false,
  lookup:(_host,opts,cb)=>{
   if(opts.all)cb(null,[pinned]);
   else cb(null,pinned.address,pinned.family);
  },
  signal
 },resolve);
 req.setTimeout(connectTimeoutMs,()=>{req.destroy(new Error('connect_timeout'))});
 req.once('error',reject);
 req.end();
});

export class ReadonlyHttpProxy {
 readonly hosts:readonly string[];
 private readonly maxBytes:number;
 private readonly maxRedirects:number;
 private readonly maxConcurrent:number;
 private readonly maxPerMinute:number;
 private readonly connectTimeoutMs:number;
 private readonly totalTimeoutMs:number;
 private readonly resolve?:ReadonlyHttpResolver;
 private readonly open:ReadonlyHttpOpener;
 private readonly now:()=>number;
 private readonly onAudit?:(event:ReadonlyHttpAuditEvent)=>void;
 private readonly pending=new Map<string,AbortController>();
 private readonly timestamps:number[]=[];
 private closed=false;

 constructor(hosts:readonly string[]|undefined,private authorized:()=>boolean,private send:ReadonlyHttpSend,options:ReadonlyHttpOptions={}){
  this.hosts=normalizeAllowedHosts(hosts);
  this.maxBytes=options.maxBytes??readonlyHttpDefaultMaxBytes;
  this.maxRedirects=options.maxRedirects??readonlyHttpDefaultMaxRedirects;
  this.maxConcurrent=options.maxConcurrent??4;
  this.maxPerMinute=options.maxPerMinute??30;
  this.connectTimeoutMs=options.connectTimeoutMs??15000;
  this.totalTimeoutMs=options.totalTimeoutMs??30000;
  this.resolve=options.resolve;
  this.open=options.open??defaultOpen;
  this.now=options.now??(()=>Date.now());
  this.onAudit=options.onAudit;
 }

 get enabled(){return this.hosts.length>0}

 close(){
  this.closed=true;
  for(const ctrl of this.pending.values())ctrl.abort();
  this.pending.clear();
 }

 private audit(ev:ReadonlyHttpAuditEvent){
  try{this.onAudit?.(ev)}catch{/* audit sink must never break proxy */}
 }

 private takeRateSlot(now:number){
  while(this.timestamps.length&&now-this.timestamps[0]>=60000)this.timestamps.shift();
  if(this.timestamps.length>=this.maxPerMinute)return false;
  this.timestamps.push(now);
  return true;
 }

 async handle(input:unknown){
  if(!input||typeof input!=='object'||this.closed)return;
  const req=input as ReadonlyHttpRequest;
  const {id}=req;
  if(typeof id!=='string'||!/^[a-f0-9]{32}$/.test(id))return;
  if(req.cancel===true){this.pending.get(id)?.abort();return}
  if(this.pending.has(id))return;

  const started=this.now();
  const rawMethod=typeof req.method==='string'?req.method.toUpperCase():'GET';
  const deny=async(status:number,deny_reason:string,host='',pathPrefix='',redirect_hops=0,bytes=0,content_type?:string)=>{
   this.audit({id,at:started,method:rawMethod,host,path_prefix:pathPrefix,status,bytes,duration_ms:Math.max(0,this.now()-started),redirect_hops,content_type,decision:'deny',deny_reason});
   await this.send({id,status,end:true});
  };

  if(!this.enabled)return deny(403,'proxy_disabled');
  if(!this.authorized())return deny(403,'unauthorized');
  if(rawMethod!=='GET'&&rawMethod!=='HEAD')return deny(405,'method_not_allowed');
  if(req.has_body===true)return deny(400,'request_body_forbidden');
  if(req.headers&&typeof req.headers==='object'){
   for(const k of Object.keys(req.headers)){
    const lk=k.toLowerCase();
    if(lk==='transfer-encoding'||lk==='content-length'&&req.headers[k]&&req.headers[k]!=='0')
     return deny(400,'request_body_forbidden');
   }
  }
  const parsed=parseReadonlyTarget(req.path,this.hosts);
  if(!parsed.ok)return deny(403,parsed.deny_reason,parsed.host,parsed.pathPrefix);
  if(this.pending.size>=this.maxConcurrent||!this.takeRateSlot(started))
   return deny(429,'rate_limited',parsed.host,parsed.pathPrefix);

  const method=rawMethod as 'GET'|'HEAD';
  const safeHeaders=sanitizeRequestHeaders(req.headers);
  const controller=new AbortController();
  this.pending.set(id,controller);
  const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(this.totalTimeoutMs)]);

  let currentUrl=parsed.url;
  let currentHost=parsed.host;
  let redirectHops=0;
  let source:IncomingMessage|undefined;
  let bytesSent=0;
  let finalContentType:string|undefined;

  try{
   for(;;){
    signal.throwIfAborted();
    if(!this.authorized())return await deny(403,'access_revoked',currentHost,parsed.pathPrefix,redirectHops);
    let pinned:LookupAddress;
    try{
     pinned=await strictResolvePublic(currentUrl.hostname,this.resolve);
    }catch{
     return await deny(403,'non_public_dns',currentHost,parsed.pathPrefix,redirectHops);
    }
    source=await this.open({url:currentUrl,method,pinned,headers:safeHeaders,signal,connectTimeoutMs:this.connectTimeoutMs});
    const status=source.statusCode??0;
    if(redirectStatuses.has(status)){
     const loc=source.headers.location;
     source.destroy();
     source=undefined;
     if(typeof loc!=='string'||!loc.trim())return await deny(502,'invalid_redirect',currentHost,parsed.pathPrefix,redirectHops);
     if(redirectHops>=this.maxRedirects)return await deny(502,'too_many_redirects',currentHost,parsed.pathPrefix,redirectHops);
     let nextUrl:URL;
     try{nextUrl=new URL(loc,currentUrl)}catch{return await deny(502,'invalid_redirect',currentHost,parsed.pathPrefix,redirectHops)}
     if(nextUrl.protocol!=='https:'||nextUrl.port!==''||nextUrl.username!==''||nextUrl.password!=='')
      return await deny(403,'redirect_protocol_blocked',nextUrl.hostname.toLowerCase(),parsed.pathPrefix,redirectHops+1);
     const nextHost=nextUrl.hostname.toLowerCase();
     if(!this.hosts.includes(nextHost))
      return await deny(403,'redirect_host_not_allowed',nextHost,parsed.pathPrefix,redirectHops+1);
     if(privateTarget(nextUrl.href,true)||hasCredential(nextUrl.pathname+nextUrl.search))
      return await deny(403,'redirect_unsafe_target',nextHost,parsed.pathPrefix,redirectHops+1);
     currentUrl=nextUrl;
     currentHost=nextHost;
     redirectHops++;
     continue;
    }
    if(status!==200){
     const mapped=status===404||status===304?status:502;
     this.audit({id,at:started,method,host:currentHost,path_prefix:parsed.pathPrefix,status:mapped,bytes:0,duration_ms:Math.max(0,this.now()-started),redirect_hops:redirectHops,decision:mapped===304?'allow':'error',deny_reason:mapped===304?undefined:'upstream_status_'+status});
     return await this.send({id,status:mapped,source_host:currentHost,untrusted:true,end:true});
    }
    const encoding=source.headers['content-encoding'];
    if(encoding&&String(encoding).toLowerCase()!=='identity')
     return await deny(502,'encoded_response',currentHost,parsed.pathPrefix,redirectHops);
    const rawCt=Array.isArray(source.headers['content-type'])?source.headers['content-type'][0]:source.headers['content-type'];
    if(!isAllowedContentType(rawCt))
     return await deny(415,'disallowed_content_type',currentHost,parsed.pathPrefix,redirectHops,0,rawCt);
    finalContentType=rawCt!.split(';',1)[0].trim().toLowerCase();
    const rawLen=source.headers['content-length'];
    const declaredLength=rawLen===undefined?undefined:Number(rawLen);
    if(declaredLength!==undefined&&(!Number.isSafeInteger(declaredLength)||declaredLength<0||declaredLength>this.maxBytes))
     return await deny(413,'response_too_large',currentHost,parsed.pathPrefix,redirectHops,0,finalContentType);

    if(method==='HEAD'){
     this.audit({id,at:started,method,host:currentHost,path_prefix:parsed.pathPrefix,status:200,bytes:0,duration_ms:Math.max(0,this.now()-started),redirect_hops:redirectHops,content_type:finalContentType,decision:'allow'});
     await this.send({id,status:200,content_type:finalContentType,length:declaredLength,source_host:currentHost,untrusted:true,end:true});
     return;
    }

    let headerSent=false;
    let nextAuthCheck=this.now()+1000;
    const emitHeader=async()=>{
     if(headerSent)return;
     headerSent=true;
     await this.send({id,status:200,content_type:finalContentType,length:declaredLength,source_host:currentHost,untrusted:true});
    };
    const emitData=async(buf:Buffer)=>{
     for(let offset=0;offset<buf.length;offset+=maxChunk){
      signal.throwIfAborted();
      await this.send({id,data:buf.subarray(offset,offset+maxChunk).toString('base64')});
     }
    };

    for await(const part of source){
     signal.throwIfAborted();
     const chunk=Buffer.isBuffer(part)?part:Buffer.from(part);
     if(!chunk.length)continue;
     if(!headerSent&&looksLikeBinaryMagic(chunk)){
      return await deny(415,'binary_payload_detected',currentHost,parsed.pathPrefix,redirectHops,0,finalContentType);
     }
     bytesSent+=chunk.length;
     if(bytesSent>this.maxBytes||declaredLength!==undefined&&bytesSent>declaredLength){
      if(!headerSent)return await deny(413,'response_too_large',currentHost,parsed.pathPrefix,redirectHops,bytesSent,finalContentType);
      throw Object.assign(new Error('response_too_large'),{httpStatus:413,denyReason:'response_too_large'});
     }
     if(this.now()>=nextAuthCheck){
      if(!this.authorized()){
       if(!headerSent)return await deny(403,'access_revoked',currentHost,parsed.pathPrefix,redirectHops,bytesSent,finalContentType);
       throw Object.assign(new Error('access_revoked'),{httpStatus:403,denyReason:'access_revoked'});
      }
      nextAuthCheck=this.now()+1000;
     }
     await emitHeader();
     await emitData(chunk);
    }
    if(declaredLength!==undefined&&bytesSent!==declaredLength)
     throw Object.assign(new Error('incomplete_response'),{httpStatus:502,denyReason:'incomplete_response'});
    await emitHeader();
    this.audit({id,at:started,method,host:currentHost,path_prefix:parsed.pathPrefix,status:200,bytes:bytesSent,duration_ms:Math.max(0,this.now()-started),redirect_hops:redirectHops,content_type:finalContentType,decision:'allow'});
    await this.send({id,end:true});
    return;
   }
  }catch(e:any){
   if(!this.closed&&!controller.signal.aborted){
    const st=typeof e?.httpStatus==='number'?e.httpStatus:signal.aborted?504:502;
    const reason=typeof e?.denyReason==='string'?e.denyReason:signal.aborted?'timeout':'network_error';
    this.audit({id,at:started,method,host:currentHost,path_prefix:parsed.pathPrefix,status:st,bytes:bytesSent,duration_ms:Math.max(0,this.now()-started),redirect_hops:redirectHops,content_type:finalContentType,decision:st===403||st===413?'deny':'error',deny_reason:reason});
    await this.send({id,status:st,end:true});
   }
  }finally{
   source?.destroy();
   this.pending.delete(id);
  }
 }
}
