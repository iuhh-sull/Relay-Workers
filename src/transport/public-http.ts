import {lookup,type LookupAddress,type LookupAllOptions} from 'node:dns';
import {isIP,type LookupFunction} from 'node:net';
import type {Dispatcher1Wrapper} from 'undici';
import ipaddr from 'ipaddr.js';
import {loopbackEndpoint,publicEndpoint} from '../config/endpoint.js';
import {WorkerError,fail} from '../core/errors.js';

type Resolver=(host:string,options:LookupAllOptions,cb:(error:NodeJS.ErrnoException|null,addresses:LookupAddress[])=>void)=>void;
type Scope='public'|'loopback';
class OutsideNetwork extends WorkerError{
 constructor(scope:Scope){super(scope==='public'?'站点未解析到公开网络地址，请核对站点设置':'本机站点未解析到回环地址')}
}

// Resolve once per connection. Never share a connection pool across scopes.
function scopedLookup(scope:Scope,resolve:Resolver=lookup):LookupFunction{
 return (host,options,callback)=>{
  resolve(host,{...options,all:true},(error,addresses)=>{
   if(error)return callback(error,[]);
   const range=scope==='public'?'unicast':'loopback';
   const allowed=addresses.filter(({address})=>ipaddr.isValid(address)&&ipaddr.process(address).range()===range);
   if(!allowed.length)return callback(new OutsideNetwork(scope),[]);
   if(options.all)callback(null,allowed);
   else callback(null,allowed[0].address,allowed[0].family);
  });
 };
}
export function publicLookup(resolve:Resolver=lookup){return scopedLookup('public',resolve)}

const blockedV4Cidrs=([
 ['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],
 ['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.168.0.0',16],
 ['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]
] as const).map(([addr,bits])=>[ipaddr.IPv4.parse(addr),bits] as const);

const blockedV6Cidrs=([
 ['::',128],['::1',128],['64:ff9b::',96],['64:ff9b:1::',48],['100::',64],
 ['2001:db8::',32],['fc00::',7],['fe80::',10],['ff00::',8]
] as const).map(([addr,bits])=>[ipaddr.IPv6.parse(addr),bits] as const);

export function isStrictPublicIp(address:string):boolean{
 if(!ipaddr.isValid(address))return false;
 const parsed=ipaddr.process(address);
 if(parsed.range()!=='unicast')return false;
 if(parsed.kind()==='ipv4')return !blockedV4Cidrs.some(([net,bits])=>(parsed as ipaddr.IPv4).match(net,bits));
 return !blockedV6Cidrs.some(([net,bits])=>(parsed as ipaddr.IPv6).match(net,bits));
}

// Fail-closed resolver: if ANY returned A/AAAA record is non-public (including
// mixed public+private answers or NAT64/IMDS/IPv4-mapped IPv6), reject the host.
export function strictResolvePublic(host:string,resolve:Resolver=lookup):Promise<LookupAddress>{
 if(!host||isIP(host))return Promise.reject(new OutsideNetwork('public'));
 return new Promise((resolvePromise,reject)=>{
  resolve(host,{all:true,verbatim:true},(error,addresses)=>{
   if(error)return reject(error);
   if(!addresses.length||!addresses.every(({address})=>isStrictPublicIp(address)))
    return reject(new OutsideNetwork('public'));
   resolvePromise(addresses[0]);
  });
 });
}

export function strictPublicLookup(resolve:Resolver=lookup):LookupFunction{
 return (host,options,callback)=>{
  if(!host||isIP(host))return callback(new OutsideNetwork('public'),[]);
  resolve(host,{...options,all:true,verbatim:true},(error,addresses)=>{
   if(error)return callback(error,[]);
   if(!addresses.length||!addresses.every(({address})=>isStrictPublicIp(address)))
    return callback(new OutsideNetwork('public'),[]);
   if(options.all)callback(null,addresses);
   else callback(null,addresses[0].address,addresses[0].family);
  });
 };
}
const pools=new Map<Scope,Dispatcher1Wrapper>();
function transport(baseURL:string,scope:Scope,forbiddenPort?:()=>number|undefined):typeof fetch{
 const port=Number(new URL(baseURL).port||80);
 return async (url,options)=>{
  if(String(url)!==baseURL+'/models'&&String(url)!==baseURL+'/responses')fail('未授权的站点或接口');
  const {Agent,Dispatcher1Wrapper}=await import('undici');
  if(forbiddenPort&&port===forbiddenPort())fail('该端口由 Relay 工作台占用，请填写本机模型网关的端口');
  // Node 24 fetch still invokes the legacy dispatcher callbacks.
  if(!pools.has(scope))pools.set(scope,new Dispatcher1Wrapper(new Agent({connect:{lookup:scopedLookup(scope)},allowH2:false})));
  const init={...options,credentials:'omit' as const,redirect:'error' as const,referrerPolicy:'no-referrer' as const,dispatcher:pools.get(scope)};
  try{return await globalThis.fetch(url,init)}
  catch(e){
   if(e instanceof Error&&e.cause instanceof OutsideNetwork)throw e.cause;
   // Node fetch rejects redirect: 'error' before exposing the 3xx response.
   // A responding server with a wrong base path is not a network outage.
   if(e instanceof TypeError&&e.cause instanceof Error&&e.cause.message==='unexpected redirect')
    fail('站点要求重定向，未跟随。请直接填写最终 API 基础地址');
   throw e;
  }
 };
}
export function publicTransport(baseURL:string):typeof fetch{
 if(publicEndpoint(baseURL)!==baseURL)fail('请检查站点地址');
 return transport(baseURL,'public')
}
export function loopbackTransport(baseURL:string,forbiddenPort?:()=>number|undefined):typeof fetch{
 if(loopbackEndpoint(baseURL)!==baseURL)fail('请检查本机回环地址');
 return transport(baseURL,'loopback',forbiddenPort)
}
