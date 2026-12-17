// A dependency warning describes the tool launcher only. File contents,
// normal stdout and command exit codes describe the user's work instead.
const launch='工具未能启动或缺少依赖';
const denied='工具权限不足';
const failed='工具反馈异常';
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
  const header=/^Script (completed|failed)\r?\nWall time:? [\d.]+ seconds?\r?\nOutput:\r?\n/i.exec(body);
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
