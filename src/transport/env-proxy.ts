import type {Dispatcher,Pool} from 'undici';
import {Failure} from '../limits.js';

// Some Node 24 builds requeue CONNECT internally on UND_ERR_SOCKET.
// Use the runtime's own bypass rules and report one failure per attempt.
type Constructor=new (options:{
 httpProxy:string,httpsProxy:string,noProxy:string,clientFactory:(url:URL,options:Pool.Options)=>unknown
})=>Dispatcher;
type Native=Dispatcher&{constructor:Constructor,closed:boolean,destroyed:boolean};
function active(options?:RequestInit):Native|undefined{
 const current=Reflect.get(globalThis,Symbol.for('undici.globalDispatcher.2'));
 if(!current||current!==Reflect.get(globalThis,Symbol.for('undici.globalDispatcher.1')))return;
 if(current.constructor?.name!=='EnvHttpProxyAgent'||!process.versions.undici?.startsWith('7.'))return;
 const target=options&&'dispatcher' in options?options.dispatcher:current;
 if(!target||Object.getPrototypeOf(target)!==current.constructor.prototype)return;
 return target as Native;
}
function slot(value:unknown,name:string):unknown{
 if(!value||typeof value!=='object')return;
 const key=Object.getOwnPropertySymbols(value).find(k=>k.description===name);
 return key&&Object.getOwnPropertyDescriptor(value,key)?.value;
}
// The runtime also accepts an explicit, fixed noProxy list, which cannot
// be reconstructed from process.env. Ask only its synchronous selector.
// Match the known Undici 7 layout before doing so. Both exits precede
// dispatch to a pool: direct rejects the null handler, proxy reads headers.
// No method, path, body or usable headers are supplied.
function usesProxy(source:Native,origin:string){
 const marker={};
 try{
  const select=slot(Object.getPrototypeOf(source),'dispatch');
  const direct=slot(source,'no proxy agent') as Dispatcher;
  const proxy=slot(source,new URL(origin).protocol.slice(0,-1)+' proxy agent') as Dispatcher;
  if(!proxy||!direct||proxy===direct)return false;
  const options=slot(direct,'options') as Record<string,unknown>;
  if(source.dispatch!==direct.dispatch||source.eventNames().length)return false;
  if(!options||options.maxOrigins!==Infinity||options.connect!==undefined||options.tls!==undefined||Object.keys(options).some(k=>!['maxOrigins','connect','tls'].includes(k)))return false;
  if((slot(direct,'factory') as Function)?.name!=='defaultFactory')return false;
  const shape=(fn:unknown)=>typeof fn==='function'?Function.prototype.toString.call(fn).replace(/\s/g,''):'';
  if(shape(select)!=='[kDispatch](opts,handler){consturl=newURL(opts.origin);constagent=this.#getProxyAgentForUrl(url);returnagent.dispatch(opts,handler);}')return false;
  if(!shape(direct.dispatch).startsWith('dispatch(opts,handler){if(!handler||typeofhandler!=="object"){thrownewInvalidArgumentError('))return false;
  if(!shape(proxy.dispatch).startsWith('dispatch(opts,handler){constheaders=buildHeaders(opts.headers);'))return false;
  if([source,direct,proxy].some(x=>Object.hasOwn(x,'dispatch'))||source.closed||source.destroyed)return false;
  Reflect.apply(select as Function,source,[{origin,get headers(){throw marker}},null]);
 }catch(e){return e===marker}
 return false;
}
// Node freezes proxy endpoints on startup, while NO_PROXY can change.
// Carry the original URI only in memory. An empty slot must stay empty
// even if the process environment was replaced before this module loaded.
function route(agent:unknown,scheme:string,owned?:WeakMap<object,URL>){
 const proxy=slot(agent,scheme+' proxy agent');
 if(!proxy)return;
 if(proxy===slot(agent,'no proxy agent'))return {uri:'',authorization:undefined};
 if(slot(proxy,'tunnel proxy')!==true||slot(proxy,'proxy tls settings')!==undefined||
    slot(proxy,'request tls settings')!==undefined)return;
 const headers=slot(proxy,'proxy headers');
 if(!headers||typeof headers!=='object'||Reflect.ownKeys(headers).some(k=>k!=='proxy-authorization'))return;
 const auth=Object.getOwnPropertyDescriptor(headers,'proxy-authorization');
 if(auth&&typeof auth.value!=='string')return;
 const config=slot(proxy,'proxy agent options') as {uri?:unknown}|undefined;
 if(typeof config?.uri!=='string'||!/^https?:\/\//.test(config.uri))return;
 const client=slot(proxy,'proxy client');
 if(!client||typeof client!=='object')return;
 if(!owned&&(client.constructor?.name!=='Pool'||Object.hasOwn(client,'connect')))return;
 const endpoint=owned?owned.get(client):slot(client,'url');
 if(!(endpoint instanceof URL)||endpoint.href!==config.uri)return;
 return {uri:config.uri,authorization:auth?.value as string|undefined};
}
function guarded(source:Native,origin:string,signal?:AbortSignal){
 try{
  const plain=route(source,'http'),secure=route(source,'https');
  const scheme=new URL(origin).protocol.slice(0,-1);
  const selected=scheme==='https'?secure:scheme==='http'?plain:undefined;
  if(!selected?.uri)return;
  const owned=new WeakMap<object,URL>();
  const copy=new source.constructor({
   httpProxy:plain?.uri??'',httpsProxy:secure?.uri??'',noProxy:'',
   clientFactory(url,options){
    let pool:Promise<Pool>|undefined;
    const client={
     close:async()=>{await (await pool)?.close()},destroy:async()=>{await (await pool)?.destroy()},
     async connect(args:Omit<Dispatcher.ConnectOptions,'origin'>){
      try{
       signal?.throwIfAborted();
       const proxy=await (pool??=import('undici').then(({Pool})=>new Pool(url,options)));
       signal?.throwIfAborted();
       const combined=signal&&args.signal instanceof AbortSignal?AbortSignal.any([signal,args.signal]):signal??args.signal;
       const result=await proxy.connect({...args,signal:combined});
       if(result.statusCode===407){
        result.socket.destroy();
        throw new Failure('auth',false,0,true,407,'代理要求认证，请核对代理设置');
       }
       return result;
      }catch(e){
       if((e as NodeJS.ErrnoException)?.code==='UND_ERR_SOCKET')throw new Error('Proxy connection closed');
       throw e;
      }
     }
    };
    owned.set(client,url);
    return client;
   }
  });
  const other=route(copy,scheme,owned);
  if(other?.uri===selected.uri&&other.authorization===selected.authorization)return copy;
  void copy.destroy().catch(()=>{});
 }catch{return}
}
export function legacyTransport(request:typeof fetch):typeof fetch{
 return async(url,options)=>{
  const source=active(options);
  if(!source)return request(url,options);
  let origin:string;
  try{origin=new URL(url instanceof Request?url.url:url).origin}catch{return request(url,options)}
  if(!usesProxy(source,origin))return request(url,options);
  const signal=options?.signal===undefined&&url instanceof Request?url.signal:options?.signal??undefined;
  // A CONNECT can outlive fetch cancellation in the native queue. Scope
  // its signal and cleanup to this request, including while awaiting headers.
  const dispatcher=guarded(source,origin,signal);
  if(!dispatcher)return request(url,options);
  // Never force a redirect through the first origin's proxy.
  const dispatch=dispatcher.dispatch.bind(dispatcher);
  dispatcher.dispatch=(opts,handler)=>String(opts.origin)===origin
   ?dispatch(opts,handler):source.dispatch(opts,handler);
  const init={...options,dispatcher};
  try{
   const response=await request(url,init);
   void dispatcher.close().catch(()=>{});
   return response;
  }catch(e){
   void dispatcher.destroy().catch(()=>{});
   if(e instanceof Error&&e.cause instanceof Failure)throw e.cause;
   throw e;
  }
 };
}
