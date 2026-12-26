import {createHash} from 'node:crypto';
import {toolFeedback} from './tool-feedback.js';

export type StuckLevel='nudge'|'pause';
export type StuckPattern='repeat_error'|'ping_pong'|'repeat_noop'|'repeat_monologue';
export type StuckSignal={
 level:StuckLevel,
 pattern:StuckPattern,
 count:number,
 tool:string,
 hint:string
};
export type StuckOptions={
 enabled?:boolean,
 threshold?:number
};

const exemptTool=/wait|poll|status|watch|sleep/i;
const readOnlyNoopTool=/^(?:(?:mcp__box__)?(?:read_file|list_files|view_image)|grep|search|find|stat|inspect)$/i;
const commandTool=/^(?:exec_command|write_stdin|run|shell|bash|powershell|pwsh|(?:mcp__box__)?run|(?:functions\.)?exec)$/i;
const scriptHeader=/^Script (completed|failed)\r?\nWall time:? [\d.]+ seconds?\r?\nOutput:\r?\n/i;
const nonZeroExit=/(?:^|\r?\n)(?:Process exited with code|Command exited with code|Exit code:|exit status)\s+([1-9]\d*)\b/i;

function normalizeArgs(raw:string){
 const trimmed=raw.trim();
 if(!trimmed.startsWith('{'))return trimmed;
 try{
  return JSON.stringify(JSON.parse(trimmed),(_,value)=>{
   if(typeof value==='number'&&(!Number.isFinite(value)||Number.isInteger(value)&&!Number.isSafeInteger(value)))throw Error();
   return value&&typeof value==='object'&&!Array.isArray(value)?
    Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]])):value;
  });
 }catch{return trimmed}
}

function outputText(output:unknown):string|undefined{
 if(typeof output==='string')return output;
 if(Array.isArray(output)){
  const parts=output.filter((p:any)=>p&&typeof p.text==='string').map((p:any)=>p.text);
  if(parts.length)return parts.join('\n');
 }
 return undefined;
}

function normalizeErrorBody(text:string){
 return text
  .replace(scriptHeader,'Script $1\nOutput:\n')
  .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g,'<ts>')
  .replace(/\b(?:pid|port|wall time)\s*[:=]?\s*\d+(?:\.\d+)?/gi,'<n>')
  .replace(/\s+/g,' ')
  .trim()
  .slice(0,240);
}

function errorSignature(toolName:string,output:unknown):string|undefined{
 const feedback=toolFeedback(output);
 const text=outputText(output);
 if(feedback)return 'fb:'+feedback+':'+(text?normalizeErrorBody(text):JSON.stringify(output).slice(0,240));
 if(commandTool.test(toolName)&&typeof text==='string'&&text.length<=131072){
  const m=nonZeroExit.exec(text);
  if(m)return 'exit:'+m[1]+':'+normalizeErrorBody(text);
 }
 return undefined;
}

function assistantMessageText(item:any):string|undefined{
 if(!item||item.role!=='assistant')return undefined;
 if(typeof item.content==='string')return item.content;
 if(Array.isArray(item.content)){
  const parts=item.content
   .filter((p:any)=>p&&typeof p.text==='string'&&(p.type==='output_text'||p.type==='text'||p.type===undefined))
   .map((p:any)=>p.text);
  if(parts.length)return parts.join('\n');
 }
 return undefined;
}

// Pure semantic loop detector over paired tool receipts in the current turn.
// Resets immediately on any user message or successful tool output, and never
// enforces a token-count cutoff.
export function detectStuck(input:any[],options:StuckOptions={}):StuckSignal|undefined{
 if(options.enabled===false||!Array.isArray(input)||!input.length)return undefined;
 const threshold=Math.max(3,Math.min(20,Math.floor(options.threshold??4)));
 const pending=new Map<string,any>();
 const streak:Array<{key:string,tool:string}>=[];
 const noopStreak:Array<{key:string,tool:string}>=[];
 const monologueStreak:string[]=[];
 for(const item of input.slice(-64)){
  if(item?.role==='user'){pending.clear();streak.length=0;noopStreak.length=0;monologueStreak.length=0;continue}
  const assistantText=assistantMessageText(item);
  if(assistantText!==undefined&&!item?.call_id){
   const norm=normalizeErrorBody(assistantText);
   if(norm.length>=24)monologueStreak.push(norm);
   continue;
  }
  if(!item?.call_id)continue;
  monologueStreak.length=0;
  if(['function_call','custom_tool_call'].includes(item.type)){
   pending.set(item.call_id,item);
   continue;
  }
  if(!['function_call_output','custom_tool_call_output'].includes(item.type))continue;
  const call=pending.get(item.call_id);
  pending.delete(item.call_id);
  if(!call||typeof call.name!=='string'||exemptTool.test(call.name)){streak.length=0;noopStreak.length=0;continue}
  const args=call.arguments??call.input;
  if(typeof args!=='string'||args.length>8192){streak.length=0;noopStreak.length=0;continue}
  const sig=errorSignature(call.name,item.output);
  if(!sig){
   streak.length=0;
   if(readOnlyNoopTool.test(call.name)){
    const text=outputText(item.output)??(item.output!=null?JSON.stringify(item.output):'');
    if(text.trim()){
     const digest=createHash('sha256').update(text).digest('hex');
     const key=JSON.stringify([call.name,call.namespace??'',normalizeArgs(args),digest]);
     noopStreak.push({key,tool:call.name});
     continue;
    }
   }
   noopStreak.length=0;
   continue;
  }
  noopStreak.length=0;
  const key=JSON.stringify([call.name,call.namespace??'',normalizeArgs(args),sig]);
  streak.push({key,tool:call.name});
 }
 if(pending.size)return undefined;

 if(streak.length>=threshold){
  const last=streak.at(-1)!;
  let repeatCount=1;
  for(let i=streak.length-2;i>=0&&streak[i].key===last.key;i--)repeatCount++;
  if(repeatCount>=threshold){
   const level:StuckLevel=repeatCount>=threshold+2?'pause':'nudge';
   const hint=level==='pause'
    ?`检测到任务连续 ${repeatCount} 次在 ${last.tool} 上重复同类失败且无新进展，已自动软暂停并保留现场，请核对报错后插话或继续。`
    :`检测到 ${last.tool} 连续 ${repeatCount} 次返回同类错误且无进展，请停止重复原参数，改用其他排查思路或说明阻塞原因。`;
   return {level,pattern:'repeat_error',count:repeatCount,tool:last.tool,hint};
  }

  const pingMin=Math.max(6,threshold+2);
  if(streak.length>=pingMin){
   const a=streak.at(-1)!,b=streak.at(-2)!;
   if(a.key!==b.key){
    let alt=2;
    for(let i=streak.length-3;i>=0;i--){
     const expected=(streak.length-1-i)%2===0?a.key:b.key;
     if(streak[i].key!==expected)break;
     alt++;
    }
    if(alt>=pingMin){
     const level:StuckLevel=alt>=pingMin+2?'pause':'nudge';
     const tools=a.tool===b.tool?a.tool:`${b.tool}/${a.tool}`;
     const hint=level==='pause'
      ?`检测到任务在 ${tools} 之间交替失败 ${alt} 轮且无新进展，已自动软暂停并保留现场，请核对后插话或继续。`
      :`检测到 ${tools} 连续交替失败 ${alt} 轮且无进展，请跳出当前循环，换用新方案或向用户说明缺少的条件。`;
     return {level,pattern:'ping_pong',count:alt,tool:tools,hint};
    }
   }
  }
 }

 const noopMin=Math.max(5,threshold+1);
 if(noopStreak.length>=noopMin){
  const last=noopStreak.at(-1)!;
  let noopCount=1;
  for(let i=noopStreak.length-2;i>=0&&noopStreak[i].key===last.key;i--)noopCount++;
  if(noopCount>=noopMin){
   const level:StuckLevel=noopCount>=noopMin+2?'pause':'nudge';
   const hint=level==='pause'
    ?`检测到任务连续 ${noopCount} 次对 ${last.tool} 执行相同只读查询并收到完全相同输出且无修改进展，已自动软暂停并保留现场，请核对后插话或继续。`
    :`检测到 ${last.tool} 连续 ${noopCount} 次以相同参数返回相同内容且无新写入，请停止重复读取，直接汇总结论或采取下一步修改。`;
   return {level,pattern:'repeat_noop',count:noopCount,tool:last.tool,hint};
  }
 }

 const monoMin=Math.max(4,threshold);
 if(monologueStreak.length>=monoMin){
  const last=monologueStreak.at(-1)!;
  let monoCount=1;
  for(let i=monologueStreak.length-2;i>=0&&monologueStreak[i]===last;i--)monoCount++;
  if(monoCount>=monoMin){
   const level:StuckLevel=monoCount>=monoMin+2?'pause':'nudge';
   const hint=level==='pause'
    ?`检测到助手在未调用工具的情况下连续 ${monoCount} 轮重复输出相同文本且无进展，已自动软暂停并保留现场，请核对后插话或继续。`
    :`检测到助手连续 ${monoCount} 轮重复相同纯文本而未执行实质操作，请直接给出最终结论或改用工具推进任务。`;
   return {level,pattern:'repeat_monologue',count:monoCount,tool:'assistant',hint};
  }
 }
 return undefined;
}
