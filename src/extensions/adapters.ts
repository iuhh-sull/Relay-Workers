import {z} from 'zod';
import {assistantId} from '../config/fields.js';
import {safeData} from '../config/catalog.js';
import {scopeSchema,type Scope} from '../permissions/index.js';
import {fail} from '../task-policy.js';
import {read} from './index.js';
import {approval,hashBytes,remember,type Receipt} from './receipts.js';

type Kind='mcp'|'hook'|'plugin'|'rules';
type Context={assistant_id?:string,project:string,provider:string,purpose:string};
type Guard={signal:AbortSignal,assertActive:()=>void};
export type Adapter<I,O>={
 id:string,kind:Kind,artifact:Uint8Array,dependencies:readonly string[],
 tool:string,operation:string,input:z.ZodType<I>,output:z.ZodType<O>,
 run:(args:I,guard:Guard)=>Promise<O>|O
};
type Result<O>={ok:true,value:O,receipt:Receipt}|{ok:false,reason:string,started:boolean};
const slots=new Map<string,number>();
const decision=z.enum(['allow','prompt','forbidden']);
function boundary<T>(schema:z.ZodType<T>,value:unknown,limit:number):T{
 safeData(value);
 const bytes=JSON.stringify(value);
 if(bytes===undefined||Buffer.byteLength(bytes)>limit)fail('扩展材料大小超限');
 const parsed=schema.parse(JSON.parse(bytes));
 safeData(parsed);
 const serialized=JSON.stringify(parsed);
 if(serialized===undefined||Buffer.byteLength(serialized)>limit)fail('扩展材料大小超限');
 return structuredClone(parsed);
}

// The host binds a reviewed implementation and its artifact together. Nothing in
// the registration JSON selects, imports or launches executable code.
export function bindAdapter<I,O>(context:Context,adapter:Adapter<I,O>){
 const {id,kind,tool,operation,input,output,run}=adapter;
 const assistant=assistantId.parse(context.assistant_id);
 const digest=hashBytes(adapter.artifact);
 const dependencies=new Set(adapter.dependencies);
 const entry=read(assistant).data.find(e=>e.manifest.id===id);
 if(!entry?.enabled||entry.manifest.kind!==kind||entry.manifest.sha256!==digest||
    !['mcp','hook','plugin','rules'].includes(kind))fail('适配器未启用或文件与已批准版本不一致');
 const m=entry.manifest;
 if(!m.tools.includes(tool)||!m.permissions.includes(operation))fail('未声明此工具或操作');
 if(m.dependencies.some(d=>!dependencies.has(d)))fail('缺少扩展依赖');
 if(kind==='rules'&&(tool!=='execpolicy'||operation!=='check'))fail('执行规则需要受信任的 execpolicy');
 const scope:Scope=scopeSchema.parse({project:context.project,provider:context.provider,purpose:context.purpose,
  source:kind,tool:id,operation,resource:tool,digest:entry.digest});
 const generation=entry.generation??0;
 const key=JSON.stringify([assistant,id]);
 const timeout=Math.min(m.timeoutMs??10000,300000);
 const capacity=Math.min(m.concurrency??1,32);
 const proof=approval(assistant,scope);
 function revalidate(){
  const current=read(assistant).data.find(e=>e.manifest.id===id);
  if(!current?.enabled||current.digest!==entry!.digest||(current.generation??0)!==generation||
    approval(assistant,scope)!==proof)fail('扩展状态或授权已变化');
 }
 return async(args:unknown,signal?:AbortSignal):Promise<Result<O>>=>{
  const controller=new AbortController();
  const stop=()=>controller.abort();
  const start=performance.now();
  let closed=false,timer:NodeJS.Timeout|undefined,started=false,phase='参数或授权校验失败';
  function assertActive(){
   if(closed||controller.signal.aborted||signal?.aborted||performance.now()-start>=timeout)fail('扩展已取消或超时');
   revalidate();
  }
  try{
   const values=boundary(input,args,32768);
   assertActive();
   const active=slots.get(key)??0;
   if(active>=capacity)return {ok:false,reason:'扩展并发已满',started:false};
   slots.set(key,active+1);
   signal?.addEventListener('abort',stop,{once:true});
   timer=setTimeout(stop,timeout);
   const cancelled=new Promise<never>((_,reject)=>{
    controller.signal.addEventListener('abort',()=>reject(new Error('cancelled')),{once:true});
   });
   // A non-cooperative timeout still consumes its slot until the callback settles.
   const execution=Promise.resolve().then(()=>{
    assertActive();
    started=true;
    phase='适配器执行异常';
    return run(values,{signal:controller.signal,assertActive});
   }).finally(()=>{
    const left=(slots.get(key)??1)-1;
    if(left)slots.set(key,left);else slots.delete(key);
   });
   const result=await Promise.race([execution,cancelled]);
   phase='输出或授权校验失败';
   const value=boundary(output,result,65536);
   if(kind==='rules')decision.parse(value);
   assertActive();
   const receipt:Receipt={id,kind,sha256:digest,digest:entry.digest,generation,grant:proof,at:Date.now()};
   remember(assistant,scope,receipt);
   return {ok:true,value,receipt};
  }catch{
   const reason=signal?.aborted?'扩展已取消':controller.signal.aborted||performance.now()-start>=timeout?'扩展超时':phase;
   return {ok:false,reason,started};
  }finally{
   closed=true;
   clearTimeout(timer);
   signal?.removeEventListener('abort',stop);
  }
 };
}
