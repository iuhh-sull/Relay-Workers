// A dependency warning describes the tool launcher only. File contents,
// normal stdout and command exit codes describe the user's work instead.
const launch='工具未能启动或缺少依赖';
const denied='工具权限不足';
const failed='工具反馈异常';
const scriptHeader=/^Script (completed|failed)\r?\nWall time:? [\d.]+ seconds?\r?\nOutput:\r?\n/i;
function comparableArgs(args:string){
 const raw=args.trim();
 if(!raw.startsWith('{'))return raw;
 try{
  return JSON.stringify(JSON.parse(raw),(_,value)=>{
   if(typeof value==='number'&&(!Number.isFinite(value)||Number.isInteger(value)&&!Number.isSafeInteger(value)))throw Error();
   return value&&typeof value==='object'&&!Array.isArray(value)?
    Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]])):value;
  });
 }catch{return raw}
}
function comparableReceipt(output:unknown){
 const strip=(s:string)=>s.replace(scriptHeader,'Script $1\nOutput:\n');
 if(typeof output==='string')return strip(output);
 if(Array.isArray(output)&&typeof output[0]?.text==='string')return [{...output[0],text:strip(output[0].text)},...output.slice(1)];
 return output;
}
// Work from paired receipts in the current turn, never from a retry counter
// or elapsed time. A successful tool or a different call breaks the streak.
export function repeatedFailure(input:any[]){
 const pending=new Map<string,any>();
 let previous='',count=0;
 for(const item of input.slice(-48)){
  if(item?.role==='user'){pending.clear();count=0;continue}
  if(!item?.call_id)continue;
  if(['function_call','custom_tool_call'].includes(item.type)){
   pending.set(item.call_id,item);
   continue;
  }
  if(!['function_call_output','custom_tool_call_output'].includes(item.type))continue;
  const call=pending.get(item.call_id);
  pending.delete(item.call_id);
  const kind=toolFeedback(item.output);
  if(!call||!kind||/wait|poll|status|watch|sleep/i.test(call.name)){count=0;continue}
  const args=call.arguments??call.input;
  if(typeof args!=='string'||args.length>8192){count=0;continue}
  const key=JSON.stringify([call.name,call.namespace,comparableArgs(args),kind,comparableReceipt(item.output)]);
  count=previous===key?count+1:1;
  previous=key;
 }
 return !pending.size&&count===3?'同一工具连续三次返回相同错误。请核对上次回执，换用可用工具或修正参数。写入结果不确定时先检查副本，仍受阻请说明已完成的工作和缺少的条件。':undefined;
}
function failure(code:unknown,message:unknown){
 if(code==='permission_denied'||code==='EACCES'||code==='EPERM')return denied;
 if(code==='spawn_failed'||code==='failed_to_spawn'||code==='executable_not_found')return launch;
 if(typeof message==='string'){
  if(/^(?:Error:\s*)?(?:failed to spawn\b|spawn [^\r\n]+ ENOENT\b|工具未启动)/i.test(message))return launch;
  if(/^(?:Error:\s*)?(?:permission denied\b|permission_denied\b|权限不足)/i.test(message))return denied;
 }
 return failed;
}
export function toolFeedback(output:unknown):string|undefined{
 let body=output;
 if(Array.isArray(body))body=body[0]?.text;
 if(typeof body==='string'){
  const header=scriptHeader.exec(body);
  if(header){
   body=body.slice(header[0].length);
   if(header[1].toLowerCase()==='failed')return failure(undefined,body);
  }
  if(typeof body!=='string'||body.length>131072||!body.startsWith('{'))return;
  try{body=JSON.parse(body)}catch{return}
 }
 if(!body||typeof body!=='object')return;
 const receipt=body as Record<string,unknown>;
 if(receipt.isError===true&&Array.isArray(receipt.content))return failure(receipt.code,receipt.content[0]?.text);
 if(receipt.ok!==false&&receipt.isError!==true&&receipt.status!=='failed')return;
 const error=receipt.error;
 if(error&&typeof error==='object'&&'code' in error)return failure(error.code,'message' in error?error.message:undefined);
 return failure(receipt.code,receipt.message??error);
}
