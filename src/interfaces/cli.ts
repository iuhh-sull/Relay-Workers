import {parseArgs} from 'node:util';

type Args=Record<string,unknown>;
type Call=(name:string,args:Args)=>Promise<{isError?:boolean,content:{type:string,text?:string}[]}>;
type Request={name:string,args:Args};
const help={
 usage:'node relay.mjs <command>  /  node server.mjs cli <command>',
 commands:[
  'list',
  'run "任务" --bundle NAME | --folder PATH [--provider SITE] | --inherit-from ID',
  'run "任务" --provider SITE --classification public|sanitized',
  'ask ID "追问"',
  'continue ID [消息]',
  'retry-mode ID continuous|limited|off [--retry-limit 1..100]',
  'stop-retry ID [--operation-id NAME] [--expected-version N]',
  'status ID',
  'wait ID [--seconds 1..85] [--after-event N]',
  'events ID [--after-event N]',
  'result ID [--offset N] [--limit 1..2000] [--source answer|previous|partial] [--reply N]',
  'collect ID [--offset N] [--limit N] [--apply]',
  'diagnostics ID',
  'disk',
  'prune [--days 14] [--keep-latest 10] [--apply] [--no-orphan-assets]',
  'doctor [--no-sandbox]',
  'call TOOL --stdin   {"...":"..."}',
  'call --stdin   {"name":"worker_wait","arguments":{"job_id":"..."}}'
 ],
 run_options:'--model NAME --effort LEVEL --role NAME --assistant-id ID --preset NAME --access read|write|exec --mode auto|commands|confirm --network disabled|public-search --persistent --retry-mode continuous|limited|off',
 notes:['run 和追问可传 --operation-id 复用同一操作编号，--wait-ms 控制等待时间。',
  'run --retry-mode continuous 每轮重试 5 次，直至成功或用 stop-retry ID 主动停止重试。--retry 是简写。省略时沿用站点设置。',
  'collect 默认查看变更。显式加 --apply 后按项目授权和回收策略处理。',
  'disk 统计本地任务库与共享素材占用；prune 默认 Dry-Run 预览过期已关闭记录与孤立素材，传 --apply 才执行清理；doctor 一键检查 Node、存储、站点配置、沙箱与多端技能同步。',
  'call 按当前 MCP 配置执行原始工具。仅 --stdin 从管道读取一份 UTF-8 JSON。']
};
class UsageError extends Error{}
function invalid(message:string):never{throw new UsageError(message)}
const stamp='operation-id expected-version';
const send='job-id message wait-ms '+stamp;
const fields:Record<string,string>={
 list:'',
 run:'task bundle folder inherit-from provider classification model effort role assistant-id preset access mode network persistent wait-ms timeout max-turns token-budget retry-mode retry '+stamp,
 'stop-retry':'job-id '+stamp,
 'retry-mode':'job-id retry-limit '+stamp,
 ask:send,continue:send,status:'job-id',wait:'job-id seconds after-event',events:'job-id after-event',
 result:'job-id offset limit source reply',collect:'job-id offset limit apply '+stamp,diagnostics:'job-id',call:'stdin'
};
const integers=new Set(['seconds','after-event','offset','limit','reply','wait-ms','expected-version','timeout','max-turns','token-budget','retry-limit']);
const object=(v:unknown):v is Args=>!!v&&typeof v==='object'&&!Array.isArray(v);

async function fromPipe(tool?:string):Promise<Request>{
 if(process.stdin.isTTY)invalid('请用管道传入 JSON。');
 const chunks:Buffer[]=[];
 let bytes=0;
 for await(const part of process.stdin){
  const data=Buffer.from(part);
  if((bytes+=data.length)>8*1024*1024)invalid('输入超过 MCP 的 8 MiB 上限。');
  chunks.push(data);
 }
 let body:unknown;
 try{body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))}
 catch{invalid('需要一份有效的 UTF-8 JSON 对象。')}
 if(!object(body))invalid('参数应为 JSON 对象。');
 if(tool!==undefined)return {name:tool,args:body};
 if(typeof body.name!=='string'||!body.name||Object.keys(body).some(k=>k!=='name'&&k!=='arguments')||
    body.arguments!==undefined&&!object(body.arguments))invalid('请传入 name 和 arguments。');
 return {name:body.name,args:body.arguments??{}};
}

// Translate only command syntax. The active MCP profile resolves and validates
// every operation, including raw calls. No private desk action is available.
export async function cliRequest([verb,...argv]:string[],full:boolean):Promise<Request>{
 if(!Object.hasOwn(fields,verb))invalid('未知命令。');
 const options:Record<string,{type:'boolean'|'string'}>={};
 for(const name of fields[verb].split(' ').filter(Boolean)){
  options[name]={type:['apply','persistent','stdin'].includes(name)?'boolean':'string'};
 }
 const {values,positionals,tokens}=parseArgs({args:argv,options,allowPositionals:true,allowNegative:true,tokens:true});
 const names=tokens.filter(t=>t.kind==='option').map(t=>t.name==='retry'?'retry-mode':t.name.replace(/^no-/,''));
 if(new Set(names).size!==names.length)invalid('同一参数请只传一次。');
 if(verb==='call'){
  if(!values.stdin||positionals.length>1)invalid('请使用 call [工具名] --stdin，并通过管道传入 JSON。');
  const raw=await fromPipe(positionals[0]);
  if(raw.name==='worker_collect'&&raw.args.op===undefined)raw.args.op='inspect';
  return raw;
 }
 const args:Args={};
 for(const [key,value] of Object.entries(values)){
  if(key==='apply')continue;
  const field=key==='retry'?'retry_mode':key.replaceAll('-','_');
  if(!integers.has(key)){args[field]=value;continue}
  if(typeof value!=='string'||!/^\d+$/.test(value)||!Number.isSafeInteger(Number(value)))
   invalid('--'+key+' 需要非负整数。');
  args[field]=Number(value);
 }
 function take(key:string,required=true){
  if(args[key]===undefined&&positionals.length)args[key]=positionals.shift();
  if(required&&!args[key])invalid('缺少 '+key+'。');
 }
 if(verb==='run')take('task');
 else if(verb!=='list')take('job_id');
 if(verb==='ask'||verb==='continue')take('message',verb==='ask');
 if(verb==='retry-mode')take('retry_mode');
 if(positionals.length)invalid('发现多余参数，含空格的任务或消息请加引号。');
 if(verb==='collect')args.op=values.apply?'collect':'inspect';
 if(verb==='stop-retry')return {name:'worker_control',args:{op:'stop_retry',...args}};
 if(verb==='retry-mode')return {name:'worker_control',args:{op:'retry_mode',...args}};
 if(!full&&verb==='list')return {name:'worker_discover',args:{view:'list'}};
 if(!full&&['status','events','result','diagnostics'].includes(verb))
  return {name:'worker_inspect',args:{view:verb,...args}};
 return {name:'worker_'+(verb==='ask'?'continue':verb),args};
}

export function parsePruneCli(argv:string[]){
 const {values,positionals,tokens}=parseArgs({
  args:argv,
  options:{
   days:{type:'string'},
   'keep-latest':{type:'string'},
   apply:{type:'boolean'},
   'orphan-assets':{type:'boolean'}
  },
  allowPositionals:true,
  allowNegative:true,
  tokens:true
 });
 if(positionals.length)invalid('prune 不接受位置参数。');
 const names=tokens.filter(t=>t.kind==='option').map(t=>t.name.replace(/^no-/,''));
 if(new Set(names).size!==names.length)invalid('同一参数请只传一次。');
 const out:Record<string,unknown>={};
 for(const [key,field] of [['days','days'],['keep-latest','keep_latest']] as const){
  if(values[key]===undefined)continue;
  const raw=values[key];
  if(typeof raw!=='string'||!/^\d+$/.test(raw)||!Number.isSafeInteger(Number(raw)))invalid('--'+key+' 需要非负整数。');
  out[field]=Number(raw);
 }
 if(values.apply!==undefined)out.apply=values.apply;
 if(values['orphan-assets']!==undefined)out.orphan_assets=values['orphan-assets'];
 return out;
}

export function parseDoctorCli(argv:string[]){
 const {values,positionals,tokens}=parseArgs({
  args:argv,
  options:{sandbox:{type:'boolean'}},
  allowPositionals:true,
  allowNegative:true,
  tokens:true
 });
 if(positionals.length)invalid('doctor 不接受位置参数。');
 const names=tokens.filter(t=>t.kind==='option').map(t=>t.name.replace(/^no-/,''));
 if(new Set(names).size!==names.length)invalid('同一参数请只传一次。');
 return {sandbox:values.sandbox};
}

export async function runCli(argv:string[],full:boolean,call:Call,local?:{disk:()=>unknown,prune:(args:Record<string,unknown>)=>unknown,doctor?:(args:{sandbox?:boolean})=>Promise<unknown>}){
 if(!argv.length||['help','--help','-h'].includes(argv[0])||argv.length===2&&['--help','-h'].includes(argv[1])){
  console.log(JSON.stringify(help));
  return;
 }
 if(local&&argv[0]==='disk'){
  if(argv.length>1){
   console.log(JSON.stringify({code:'INVALID_CLI_ARGUMENTS',message:'disk 不接受额外参数。',retry_hint:'node relay.mjs help'}));
   process.exitCode=2;
   return;
  }
  console.log(JSON.stringify(local.disk()));
  return;
 }
 if(local&&argv[0]==='prune'){
  let parsed:Record<string,unknown>;
  try{parsed=parsePruneCli(argv.slice(1))}
  catch(e){
   console.log(JSON.stringify({code:'INVALID_CLI_ARGUMENTS',message:e instanceof UsageError?e.message:'prune 参数无效。',retry_hint:'node relay.mjs help'}));
   process.exitCode=2;
   return;
  }
  console.log(JSON.stringify(local.prune(parsed)));
  return;
 }
 if(local?.doctor&&argv[0]==='doctor'){
  let parsed:{sandbox?:boolean};
  try{parsed=parseDoctorCli(argv.slice(1))}
  catch(e){
   console.log(JSON.stringify({code:'INVALID_CLI_ARGUMENTS',message:e instanceof UsageError?e.message:'doctor 参数无效。',retry_hint:'node relay.mjs help'}));
   process.exitCode=2;
   return;
  }
  console.log(JSON.stringify(await local.doctor(parsed)));
  return;
 }
 let request:Request;
 try{request=await cliRequest(argv,full)}
 catch(e){
  // parseArgs and JSON errors may echo sensitive command text.
  console.log(JSON.stringify({code:'INVALID_CLI_ARGUMENTS',message:e instanceof UsageError?e.message:'命令参数无效。',retry_hint:'node relay.mjs help'}));
  process.exitCode=2;
  return;
 }
 const result=await call(request.name,request.args);
 const item=result.content[0];
 if(item?.type!=='text'||!item.text)throw Error('Missing tool receipt');
 if(result.isError)process.exitCode=1;
 console.log(item.text);
}
