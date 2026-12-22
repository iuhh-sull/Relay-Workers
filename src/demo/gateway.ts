// Network adapter for the separately built rehearsal entry. There is no
// pass-through request, SDK inference or lookup of a real credential here.
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {config,fail} from '../policy.js';
import {runtime} from '../transport/retry.js';
import {clientFor,catalog} from '../gateway.js';
export {safeEnv,metric,route,catalog,errCode,observeSdk,recordUsage} from '../gateway.js';

function summarize(input:string,examples:string[]=[],english=false){
 let task=input;
 const marker='同站工作交接 v2。';
 if(input.startsWith(marker)&&!input.includes('\n最新用户输入\n')){
  // The rehearsal should count the user's numbers, never the checkpoint
  // time, generation, hashes and execution IDs in a recovery prompt.
  try{
   const data=JSON.parse(input.split('\n',2)[1]);
   if(typeof data.latest==='string')task=data.latest;
   else if(typeof data.request==='string')task=data.request;
  }catch{/* A user message may also start with these words. */}
 }
 task=task.split('\n最新用户输入\n').at(-1)!.split('\n任务要求：\n').at(-1)!;
 const values=[task,...examples].join('\n').match(/[+-]?(?:\d+\.\d+|\d+)/g)??[];
 const total=values.reduce((sum,n)=>sum+Number(n),0);
 if(english){
  const lines=['Local demo · Text statistics','Characters in this message · '+Array.from(task).length,'Numbers found · '+values.length];
  if(examples.length)lines.push('Demo text files included · '+examples.length);
  if(values.length)lines.push(Number.isFinite(total)?'Total '+Number(total.toPrecision(12))+'.':'The result is too large to display.');
  else lines.push('Try asking for the sum of 3, 5 and 7.');
  lines.push('Calculated locally without calling a model.');
  return lines.join('\n');
 }
 const lines=['本地演练 · 文字统计','本轮共 '+Array.from(task).length+' 个字符，找到 '+values.length+' 个数字。'];
 if(examples.length)lines.push('已包含 '+examples.length+' 个演练文字副本。');
 if(values.length){
  lines.push(Number.isFinite(total)?'合计 '+Number(total.toPrecision(12))+'。':'数值过大，已跳过合计。');
 }else lines.push('可以试着追问「统计 3、5、7」。');
 lines.push('以上结果由本地规则生成，没有调用模型。');
 return lines.join('\n');
}
const frame=(data:unknown)=>'data: '+JSON.stringify(data)+'\n\n';
const local:typeof fetch=async (url,init)=>{
 const p=config.providers.xingchi;
 init?.signal?.throwIfAborted();
 if(String(url)===p.baseURL+'/models'){
  return Response.json({object:'list',data:[{id:p.model,object:'model',context_window:128000}]});
 }
 if(String(url)!==p.baseURL+'/responses'||init?.method!=='POST')fail('演练不支持此请求');
 const body=JSON.parse(String(init.body));
 const last=body.input.at(-1);
 if(body.model!==p.model||body.stream!==true||last?.role!=='user'||typeof last.content!=='string')fail('请使用本地演练示例');
 await delay(300,undefined,{signal:init.signal??undefined});
 const text=summarize(last.content,body.examples,body.englishDemo===true);
 const item={id:randomUUID(),type:'message',role:'assistant',content:[{type:'output_text',text}]};
 const response={id:randomUUID(),status:'completed',reasoning:body.reasoning,output:[item]};
 // Do not fabricate token or test receipts. The real parser commits this SSE.
 const stream=new ReadableStream<Uint8Array>({
  async start(controller){
   const encode=(s:string)=>new TextEncoder().encode(s);
   controller.enqueue(encode(frame({type:'response.output_text.delta',delta:text})));
   await delay(350,undefined,{signal:init.signal??undefined});
   controller.enqueue(encode(frame({type:'response.completed',response})));
   controller.close();
  }
 });
 return new Response(stream,{headers:{'content-type':'text/event-stream'}});
};

export async function connect(id:string){
 if(id!=='xingchi')fail('演练仅支持本地示例站点');
 return clientFor(id,'offline-rehearsal',local,{...runtime,accounting:undefined});
}
export async function health(id:string,signal?:AbortSignal){
 return {id,demo:true,ok:true,models:await catalog(await connect(id),signal)};
}

export function currentDeskPort():number|undefined{return undefined}
