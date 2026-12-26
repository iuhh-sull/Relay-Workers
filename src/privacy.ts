import ipaddr from 'ipaddr.js';
import {find as links} from 'linkifyjs';

// Classification is based on the transport envelope and granted capabilities,
// never on an origin label asserted by a model or by a web page.
type Source='公开检索结果'|'公开模型历史'|'文件或工具输出'|'工具调用历史'|'任务输入'|'模型历史'|'协议字段'|'本地指令';
const identityFinding='请核对身份信息与代码语义';
type Finding={source:Source,kind:string,action:'阻断',line?:number,column?:number};
const token=/(?<![a-z0-9_])(?:sk-[a-z0-9_-]{18,}|(?:ghp|gho|ghs|hf|github_pat)_[a-z0-9_]{24,})(?![a-z0-9_-])/gi;
const pem=/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
const home=/[a-z]:[\\/]+users[\\/]+[^\\/\r\n<>\s]+/i;
const opaque=new Set(['id','call_id','encrypted_content','prompt_cache_key','item_id','previous_response_id']);
const field=/^(?:api[_-]?key|authorization|cookie|password|secret|access[_-]?token)$/i;
const control=/[\x00-\x08\x0b-\x1f\x7f]/g;
const norm=(s:string)=>s.replace(/[\\/]+/g,'/').toLowerCase();

// Only local calls have source-bearing arguments. Keep user messages,
// instructions, hosted searches and all correlation metadata on their own path.
const localTool=/^(?:exec_command|write_stdin|(?:mcp__box__)?(?:list_files|read_file|write_file|edit_file|apply_patch|run|view_image))$/;
function historyField(item:any){
 if(typeof item?.call_id!=='string'||!item.call_id||item.role!=null&&item.role!=='assistant')return;
 if(item.type==='function_call'&&[undefined,null,'mcp__box','box'].includes(item.namespace)&&localTool.test(item.name))
  return 'arguments';
 if(item.type==='custom_tool_call'&&[undefined,null,'functions'].includes(item.namespace)&&
    ['exec','functions.exec','apply_patch'].includes(item.name)&&typeof item.input==='string'&&
    !item.input.includes('tools.web__run'))return 'input';
}

// box-adapter emits JSON literals inside these exact code-mode wrappers.
// Decode only lossless envelopes, without executing JavaScript or dropping
// unknown text, duplicate keys, or a second call on the same line.
function historyContent(value:string,field:string){
 const payload=(wire:string)=>{
  const data=JSON.parse(wire);
  if(!canonicalJson(data,wire))throw Error();
  // Native commands quote the entire script as one literal. Restore only
  // the exact launcher form so code is not mistaken for a string literal.
  const prefix="exec \"$RELAY_TASK_SHELL\" -c '";
  if(typeof data?.cmd==='string'&&data.cmd.startsWith(prefix)&&data.cmd.endsWith("'")){
   const cmd=data.cmd.slice(prefix.length,-1).replaceAll("'\\''","'");
   if(prefix+cmd.replaceAll("'","'\\''")+"'"===data.cmd)data.cmd=cmd;
  }
  return data;
 };
 try{
  if(field==='arguments')return payload(value);
  if(!value.startsWith('text(await tools.')&&!value.startsWith('// @exec: '))return;
  const body=value.replace(/^\/\/ @exec: \{(?:"(?:yield_time_ms|max_output_tokens)":\d+,?){1,2}\}\r?\n/,'');
  const calls=body.trimEnd().replace(/;$/,'').split(/;\r?\n/);
  if(calls.length>500)return;
  return calls.map(line=>{
   const match=/^text\(await tools\.(\w+)\(([\s\S]*)\)\)$/.exec(line);
   if(!match||!localTool.test(match[1]))throw Error();
   return payload(match[2]);
  });
 }catch{return}
}

export function inspectPayload(req:any,publicOnly:boolean,key:string,profile:string=''){
 const findings:Finding[]=[];
 let blocked=false;
 const record=(source:Source,kind:string,action:Finding['action'])=>{
  if(action==='阻断')blocked=true;
  if(!findings.some(f=>f.source===source&&f.kind===kind&&f.action===action))findings.push({source,kind,action})
 };
 function visit(x:any,src:Source,k='',depth=0):any{
  if(blocked)return x;
  if(depth>80){record(src,'内容嵌套过深','阻断');return x}
  if(typeof x==='string'){
   const publicText=src==='公开检索结果'||src==='公开模型历史';
   if(key&&x.includes(key)){record(src,'当前站点的实际凭据','阻断');return x}
   if(profile&&(norm(x)===norm(profile)||norm(x).includes(norm(profile)+'/'))){record(src,'当前用户目录','阻断');return x}
   // This route has no local inputs or authenticated tools. Keep public documents verbatim.
   if(publicText&&!field.test(k)&&x.search(completeKey)===-1)return x;
   if(pem.test(x)){record(src,'私钥块','阻断');return x}
   if(field.test(k)&&x.trim()&&!/^(?:redacted|\[redacted\]|none|null|\*+|<[^<>]+>|\$\{[A-Z_]+\})$/i.test(x.trim())){
    record(src,'结构化认证字段','阻断');return x
   }
   if(src==='文件或工具输出'||src==='工具调用历史'){
    // The CLI wraps MCP content in JSON and read_file returns a JSON
    // string inside it. Inspect the decoded text without rewriting the wire.
    const content=src==='文件或工具输出'?boxContent(x)?.value??historyContent(x,'input'):
     depth===0?historyContent(x,k):undefined;
    if(content!==undefined){
     visit(content,src,'',depth+1);
     return x
    }
    const hit=copyFinding(x);
    if(hit){
     const kind=hit.kind==='身份信息'?identityFinding:hit.kind==='凭据格式'?'凭据格式片段':
      hit.kind==='私钥或证书'?'私钥块':'本地目录或私有地址';
     record(src,kind,'阻断');
     Object.assign(findings[0],{line:hit.line,column:hit.column});
    }
    return x
   }
   if(home.test(x)||x.search(privateHome)!==-1||hasPrivateAddress(x)){record(src,'本地目录或私有地址','阻断');return x}
   if(opaque.has(k)&&!/^(?:sk-|ghp_|ghs_|gho_|hf_|github_pat_)/i.test(x))return x;
   if(x.search(token)!==-1||hasCredential(x))record(src,'凭据格式片段','阻断');
   if(!blocked&&x.search(identity)!==-1)return redact(x)
   return x
  }
  if(x&&typeof x==='object'){
   for(const name of Object.keys(x)){
    if(blocked)break;
    if(key&&name.includes(key)){record(src,'当前站点的实际凭据','阻断');break}
    if((src==='工具调用历史'||src==='文件或工具输出')&&(copyFinding(name)||/^(?:passwd|(?:refresh|id)[_-]?token)$/i.test(name)||
      field.test(name)&&typeof x[name]!=='string')){record(src,'敏感参数字段','阻断');break}
    x[name]=visit(x[name],src,name,depth+1)
   }
  }
  return x
 }
 for(const name of Object.keys(req)){
  if(key&&name.includes(key)){record('协议字段','当前站点的实际凭据','阻断');break}
  if(name!=='input'||!Array.isArray(req.input)){
   req[name]=visit(req[name],name==='instructions'?'本地指令':'协议字段',name);
   continue
  }
  req.input.forEach((item:any,i:number)=>{
   const tool=['function_call_output','custom_tool_call_output'].includes(item?.type);
   const source:Source=item?.role==='user'?'任务输入':['system','developer'].includes(item?.role)?'本地指令':publicOnly&&(item?.role==='assistant'||['function_call','custom_tool_call','web_search_call'].includes(item?.type))?'公开模型历史':'模型历史';
   const history=!publicOnly&&historyField(item);
   if((tool||history)&&typeof item==='object'){
    for(const name of Object.keys(item)){
     if(key&&name.includes(key)){record('协议字段','当前站点的实际凭据','阻断');break}
     const origin:Source=history===name?'工具调用历史':tool&&name==='output'?
      (publicOnly?'公开检索结果':'文件或工具输出'):'协议字段';
     item[name]=visit(item[name],origin,name)
    }
   }else req.input[i]=visit(item,source)
  })
 }
 return {blocked,findings}
}

// Accept pretty printed JSON only if removing structural whitespace gives
// the exact same envelope. Never silently discard a duplicate key or suffix.
function canonicalJson(value:unknown,wire:string){
 const encoded=JSON.stringify(value);
 if(encoded===wire)return true;
 let i=0,quoted=false,escaped=false;
 for(const ch of wire){
  if(!quoted&&/[ \t\r\n]/.test(ch))continue;
  if(!encoded.startsWith(ch,i))return false;
  i+=ch.length;
  if(escaped)escaped=false;
  else if(ch==='\\')escaped=true;
  else if(ch==='"')quoted=!quoted;
 }
 return i===encoded.length;
}
function boxContent(wire:string){
 // Code mode can print a textual receipt header before the JSON value.
 // Keep that header in scope for the same credential checks as the body.
 const boundary=wire.indexOf('Output:\n');
 const prefix=boundary>=0&&boundary<512&&/^(?:Script completed|Chunk ID:|Wall time:|Output:\n)/.test(wire)?
  wire.slice(0,boundary+8):'';
 const body=wire.slice(prefix.length).trim();
 if(!/^["{\[]/.test(body))return;
 try{
  const data=JSON.parse(body);
  if(!canonicalJson(data,body))return;
  const block=(v:any)=>['text','input_text','output_text'].includes(v?.type)&&typeof v.text==='string'&&
   Object.keys(v).every(k=>k==='text'||k==='type');
  const content=(v:any)=>Array.isArray(v)&&v.every(block);
  const execution=(v:any)=>typeof v==='string'||content(v);
  const scalar=(v:any)=>v===null||['string','number','boolean'].includes(typeof v);
  if(!execution(data)&&!block(data)&&
    !(content(data?.content)&&Object.keys(data).every(k=>k==='content'||k==='isError'&&typeof data[k]==='boolean'))&&
    !((execution(data?.output)||typeof data?.stdout==='string')&&Object.entries(data).every(([k,v])=>
      k==='output'?execution(v):k==='metadata'?v&&typeof v==='object'&&Object.entries(v).every(([key,val])=>
       /^(?:duration_seconds|exit_code|original_token_count)$/.test(key)&&scalar(val)):
      /^(?:stdout|stderr|chunk_id|wall_time_seconds|exit_code|session_id|original_token_count|code|timeout|truncated|isolated)$/.test(k)&&scalar(v))))return;
  return {value:prefix?[prefix,data]:data,data,prefix};
 }catch{return}
}

// Only rewrite display fields of recognised local receipts. IDs, exit
// codes, tool declarations and history are never used as display text.
function maskedOutput(output:unknown,key:string,profile:string){
 let useful=false,changed=0;
 function display(value:any,depth=0):any{
  if(depth>64)return value;
  if(Array.isArray(value))return value.map(item=>display(item,depth+1));
  if(value&&typeof value==='object'){
   const result={...value};
   for(const k of ['text','content','output','stdout','stderr'])if(Object.hasOwn(result,k))
    result[k]=display(result[k],depth+1);
   return result;
  }
  if(typeof value!=='string')return value;
  const envelope=boxContent(value);
  if(envelope){
   const before=changed;
   const inner=display(envelope.data,depth+1);
   return before===changed?value:envelope.prefix+JSON.stringify(inner);
  }
  const marker='[本机已遮蔽敏感内容]';
  // A key block can span many lines. Do not keep its unlabelled body.
  const body=value.replace(privateBlock,marker);
  if(body!==value)changed++;
  const masked=maskIdentities(body,'',false);
  if(masked!==body)changed++;
  const rows=masked.split('\n'),original=body.split('\n');
  let retained=false;
  // Classify each original line before replacing identities, so a URL
  // containing a password cannot lose its authentication marker first.
  for(const [i,line] of original.entries()){
   const risk=copyFinding(line,true);
   if(key&&line.includes(key)||profile&&(norm(line)===norm(profile)||norm(line).includes(norm(profile)+'/'))||
      risk){
    // A multiline assignment, continuation or heredoc can carry an
    // unlabelled secret on the next line. Withhold this display field.
    if(risk?.kind==='凭据格式'&&i+1<original.length&&
      (/["']{3}|`|<<|[\\=:\[({+|?>]\s*$/.test(line)||/^\s*(?:\?\?|[+|&])/.test(original[i+1])||
       /["'][^"'\n]*$/.test(line.replace(/"[^"]*"|'[^']*'/g,'')))){
     changed++;
     return marker;
    }
    rows[i]=marker;
    changed++;
   }else if(rows[i].trim()&&rows[i]!==marker)retained=true;
  }
  useful||=retained;
  return rows.join('\n');
 }
 const result=display(output);
 if(changed&&useful)return result;
}

// A failed local operation can still have a valid receipt. Keep its call id
// and the other results, withhold the risky payload, then scan the final wire
// request in full. No substitution in the on-disk file, code or receipt.
export function outboundPayload(req:any,publicOnly:boolean,key:string,profile=''){
 const filtered:{source:Source,kind:string,action:'已局部遮蔽'|'已省略本项',line?:number,column?:number}[]=[];
 if(!publicOnly&&Array.isArray(req.input))for(const item of req.input){
  const history=historyField(item);
  if(history&&item[history]!=null){
   // Probe only the historical arguments. The full request below still
   // checks IDs, tool names and all other fields before it leaves the relay.
   const {findings}=inspectPayload({input:[{type:item.type,name:item.name,call_id:item.call_id,
    [history]:item[history]}]},false,key,profile);
   const hit=findings[0];
   if(hit?.source==='工具调用历史'){
    item[history]=history==='arguments'?'{}':'// 本机已省略此项历史参数。请查看原回执，勿重放。';
    filtered.push({...hit,action:'已省略本项'});
   }
   continue;
  }
  if(!['function_call_output','custom_tool_call_output'].includes(item?.type)||
      typeof item?.call_id!=='string'||!item.call_id||item.output==null)continue;
  const probe=(output:unknown)=>inspectPayload({input:[{type:item.type,output}]},false,key,profile);
  const check=probe(item.output);
  if(!check.blocked)continue;
  const {source,kind,line,column}=check.findings[0];
  const sample=typeof item.output==='string'?item.output:'';
  const finding=sample?copyFinding(sample):undefined;
  const location=line?{line,column}:finding?{line:finding.line,column:finding.column}:key&&sample.includes(key)?locationAt(sample,sample.indexOf(key)):{};
  const masked=maskedOutput(item.output,key,profile);
  if(masked!==undefined&&!probe(masked).blocked){
   item.output=masked;
   filtered.push({source,kind,...location,action:'已局部遮蔽'});continue
  }
  item.output='[本机未外发此项工具结果 · '+kind+(location.line?' · 第 '+location.line+' 行第 '+location.column+' 列':'')+'。请按其余材料继续，勿重放已执行的操作。]';
  filtered.push({source,kind,...location,action:'已省略本项'});
 }
 const checked=inspectPayload(req,publicOnly,key,profile);
 return {blocked:checked.blocked,findings:[...checked.findings,...filtered]};
}

// Only classify literals. This process never resolves a hostname, fetches
// a search result or attaches local browser state to a hosted search.
export function privateTarget(url:string,strict=false){
 try{
  const u=new URL(url);
  const host=u.hostname.replace(/^\[|\]$|\.$/g,'').toLowerCase();
  if(u.username||u.password||!['http:','https:'].includes(u.protocol))return true;
  if(ipaddr.isValid(host))return ipaddr.process(host).range()!=='unicast';
  return /(?:^|\.)(?:localhost|local|internal|localdomain|lan|home\.arpa)$/.test(host)||
    strict&&!host.includes('.');
 }catch{return strict}
}
const addresses=/https?:\/\/[^\s"'<>\\，。；）】]+/gi;
function loopbackExample(raw:string){
 const value=raw.replace(/[),;.}`]+$/g,'');
 if(!/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:\/[a-z0-9_.~/-]*)?$/i.test(value))return false;
 if(!URL.canParse(value))return false;
 if(/\/\.{1,2}(?:\/|$)/.test(value))return false;
 const path=new URL(value).pathname;
 return !/(?:^|\/)(?:home|private|credentials?|secrets?|tokens?|\.env)(?:\/|$)/i.test(path)&&!path.includes('//');
}
function homeOffset(value:string,copy:boolean){
 const first=value.search(privateHome);
 if(first<0||!copy||!value.includes('://'))return first;
 // /v1/users/42 in a local fixture is a route. Blank just its URL for
 // this check, leaving every other offset and the actual payload intact.
 return value.replace(addresses,url=>loopbackExample(url)?' '.repeat(url.length):url).search(privateHome);
}
export function hasPrivateAddress(value:string,copy=false){
 if(!/https?:\/\//i.test(value))return false;
 for(const [url] of value.matchAll(addresses)){
  // Local service routes are ordinary source and test output. Never use
  // this exception to decide which destinations can be searched or opened.
  if(copy&&loopbackExample(url))continue;
  if(privateTarget(url))return true;
 }
 return false
}
export function publicSearchArguments(args:unknown){
 const probe={input:[{type:'function_call_output',output:args}]};
 if(inspectPayload(probe,false,'').blocked)return false;
 const visit=(v:unknown):boolean=>{
  if(typeof v==='string'){
   if(/(?:file|smb|ftp):\/\/|(?:^|\s)(?:\/(?:work|mnt|tmp|etc|proc|var)(?:\/|$)|[a-z]:[\\/]|\\\\)/i.test(v))return false;
   for(const [url] of v.matchAll(addresses))if(privateTarget(url,true))return false;
   return links(v).every(l=>l.type!=='email'&&(l.type!=='url'||!privateTarget(l.href,true)));
  }
  return !v||typeof v!=='object'||Object.values(v).every(visit)
 };
 return visit(args)
}

export function publicAnswer(text:string,key:string,web=false){
 if(key)text=text.replaceAll(key,'[已遮蔽站点凭据]');
 if(web)return text.replace(control,'').replace(completeKey,'[已遮蔽私钥块]');
 return text.replace(control,'').replace(token,'[已遮蔽凭据片段]')
  .replace(/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g,'[已遮蔽私钥块]')
}
export function titleRequest(req:any){
 const props=req?.text?.format?.schema?.properties;
 if(props?.title&&Object.keys(props).length===1)return true;
 const prompt=String(req?.instructions??'').slice(0,500);
 return /^(?:you (?:are|will be).{0,160})?(?:generate|create|provide|write) (?:a |the )?(?:short |concise )?(?:conversation |session |thread |task )?title\b/i.test(prompt)
}
export function titleOnly(text:string,req:any,task:string){
 if(!text||text.length>600||!text.trim().startsWith('{'))return false;
 try{
  const data=JSON.parse(text);
  if(!data||typeof data.title!=='string'||Object.keys(data).length!==1)return false;
  const schema=req.text?.format?.schema?.properties;
  if(schema?.title&&Object.keys(schema).length===1)return true;
  // A research brief can mention many article titles without asking for a single title.
  return !/(?:写|起|取|拟|生成|返回|输出|提供)(?:出|一[个条份]|一个简短的)?(?:会话|任务|文章)?标题(?:[。！!.\s]|$)|["']title["']\s*:|(?:return|give|write|generate|create) (?:only )?(?:a |the )?(?:short )?title\b/i.test(task)
 }catch{return false}
}

// A keyed tag keeps placeholders stable without retaining the original text.
import {createHmac,randomBytes} from 'node:crypto';
const identity=/(?<![\w.+-])[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b1[3-9]\d{9}\b|\b\d{17}[\dX]\b/gi;
const privateHome=/(?:[a-z]:[\\/]+(?:users|documents and settings)[\\/]+|\/(?:home|Users?)[\\/]+)[^\\/\r\n<>"'\s]+/gi;
const completeKey=/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g;
const privateBlock=/-----BEGIN ([A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE))-----[\s\S]*?(?:-----END \1-----|$)/g;
// Keep detection, placeholder validation and local masking on the same field names.
export const protectedFieldPattern=/(?:password|passwd|(?:api|signing)[_-]?key|(?:(?:client|webhook|jwt)[_-]?)?secret|(?:access|refresh|id|oauth)[_-]?token)/.source;
const credential=new RegExp(String.raw`(?<![a-z0-9_])(?:sk|pk|ghp|gho|ghs|github_pat|hf)[_-][\w-]{10,}|\bAKIA[A-Z0-9]{16}\b|\bBearer\s+[^\s"',;]+|https?:\/\/[^\s/@:]+:[^\s/@]+@[^\s/]+|(?:authorization|cookie|${protectedFieldPattern})(?!\s*:\s*(?:string|number|boolean|unknown|never|null|undefined)\s*[,;})])\s*["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n]+)`,'gi');
export function createRedactor(key=randomBytes(32)){
 const tag=(type:string,x:string)=>'['+type+'-'+createHmac('sha256',key).update(x).digest('hex').slice(0,10)+']';
 return (text:string)=>text.replace(control,'')
  .replace(privateBlock,'[已阻断私钥或证书]')
  .replace(credential,'[已阻断认证信息]')
  .replace(addresses,x=>privateTarget(x)?tag('私有地址',x):x)
  .replace(privateHome,x=>tag('用户目录',x))
  .replace(identity,x=>tag(x.includes('@')?'邮箱':x.length===11?'电话':'身份号码',x));
}
export const redact=createRedactor();
// Keep the log redactor conservative. For code input, exclude only complete
// empty placeholders or environment references with no inline fallback.
const placeholder=new RegExp(String.raw`\b${protectedFieldPattern}["']?[ \t]*[:=][ \t]*(?:""|''|\[redacted\]|"\[redacted\]"|'\[redacted\]'|"\[relay-protected-[a-f0-9]{64}\]"|'\[relay-protected-[a-f0-9]{64}\]'|process\.env\.[a-z_][a-z0-9_]*|(?:os\.environ|process\.env)\[[ \t]*["'][a-z_][a-z0-9_]*["'][ \t]*\]|(?:os\.getenv|os\.environ\.get)\([ \t]*(?:"[a-z_][a-z0-9_]*"|'[a-z_][a-z0-9_]*')[ \t]*\))(?=[ \t]*(?:[,;})\]\r\n]|\/\/|#|$))`,'gi');
// Keep the existing signing-key UUID exception limited to a complete literal.
const signingId=/\bsigning[_-]?key["']?[ \t]*[:=][ \t]*(["'])([a-f0-9-]{36})\1(?=[ \t]*(?:[,;})\]\r\n]|\/\/|#|$))/gi;
const shortColumn=/\b(?:sk|pk)_(?!(?:live|test|prod|secret)_)[a-z]{2,8}_[a-z]{2,8}\b(?!-)/g;
// Check just the RHS of a source assignment. This is a deliberately small
// expression grammar, not a general "looks like code" exception. In
// particular no literal fallback, concatenation, arbitrary call or computed
// property access can be part of a reference.
const jsIdentifier=String.raw`[a-zA-Z_$][\w$]*`;
const variable=String.raw`(?:${jsIdentifier}(?:\.${jsIdentifier}){0,5})`;
const reference=String.raw`(?:(?:process\.)?env\.${jsIdentifier}|this\.(?:(?:config|options)\.)?${jsIdentifier})`;
const buffer=String.raw`Buffer\.from\([ \t]*${variable}(?:[ \t]*,[ \t]*(?:"(?:utf-?8|base64|hex)"|'(?:utf-?8|base64|hex)'))?[ \t]*\)`;
const bearerTemplate='`Bearer[ \\t]+\\$\\{[ \\t]*'+variable+'[ \\t]*\\}`';
const codeValue=new RegExp('^(?:'+[reference,buffer,bearerTemplate,'"synthetic-key"',"'synthetic-key'"].join('|')+')');
const codeField=new RegExp(String.raw`\b(?:authorization|cookie|${protectedFieldPattern})["']?[ \t]*[:=][ \t]*`,'gi');
function sourceReferences(text:string,name:string){
 // Match the package label alone. Contents, including other properties on
 // the same line, must still undergo the complete credential scan.
 const npm=/(?:^|\/)(?:package-lock|npm-shrinkwrap|package)\.json$/i.test(name);
 if(npm||!name)text=text.replace(/"cookie"[ \t]*:[ \t]*(?=\{)/g,(key,index)=>{
  const start=index+key.length+1;
  const tail=text.slice(start,start+256);
  const packageEntry=/^\s*"(?:version|resolved|integrity|requires|dependencies)"\s*:/.test(tail);
  const fragment=start+tail.length===text.length&&!tail.trim();
  return packageEntry||fragment?' '.repeat(key.length):key;
 });
 const python=/\.pyi?$/i.test(name);
 if(name&&!python&&!/\.(?:[cm]?[jt]sx?|vue|svelte)$/i.test(name))return text;
 // Blank the recognised span only for the classifier. The original copy
 // and outbound bytes remain intact, as do offsets and all adjacent fields.
 let end=0;
 const fragments:string[]=[];
 for(const m of text.matchAll(codeField)){
  const from=m.index+m[0].length;
  const rhs=text.slice(from,from+1024);
  // Only a single property read, or a form lookup with no default. Keep
  // inline strings, concatenations and adjacent assignments in the scan.
  const value=(python?/^(?:request\.)?form\.get\([ \t]*["'](?:password|passwd|secret|api_key|token)["'][ \t]*\)/i.exec(rhs):
   codeValue.exec(rhs))?.[0]??(name?/^[a-zA-Z_$][\w$]*(?:\.[a-zA-Z_$][\w$]*){1,5}/.exec(rhs)?.[0]:undefined);
  if(!value)continue;
  const to=from+value.length;
  const tail=text.slice(to,to+512);
  if(to+tail.length<text.length&&!tail.trim())continue;
  if(!/^[ \t]*(?:[,;})\]]|\/\/|[\r\n]|$)/.test(tail)||
     /^[ \t]*(?:\/\/[^\r\n]*)?[\r\n]\s*[+|&?.\[*/-]/.test(tail))continue;
  if(value.startsWith('`')&&!/^authorization\b/i.test(m[0]))continue;
  if(/^['"]/.test(value)&&!/^api[_-]?key\b/i.test(m[0]))continue;
  // Leave identifiers in scope for the independent token checks.
  const stop=from+(value.startsWith('`')?'`Bearer'.length:0);
  fragments.push(text.slice(end,m.index),' '.repeat(stop-m.index));
  end=stop;
 }
 return end?fragments.join('')+text.slice(end):text;
}
function credentialView(text:string,sourceName?:string){
 if(sourceName!==undefined)text=sourceReferences(text,sourceName);
 const blank=(v:string)=>' '.repeat(v.length);
 // Keys are case-insensitive. A protected marker must match its exact wire spelling.
 return text.replace(signingId,(v,_q,id)=>uuidLiteral.test(id)?blank(v):v)
   .replace(placeholder,v=>/\[relay-protected-/i.test(v)&&!/\[relay-protected-[a-f0-9]{64}\]/.test(v)?v:blank(v)).replace(shortColumn,blank);
}
// Controlled Shannon entropy check scoped strictly to security-adjacent
// assignment contexts, exempting UUIDs, pure hex digests, code refs and placeholders.
const entropyAssignment=/(?:^|[\s,{(\[;"'])\b((?:[a-z0-9]+[_-])?(?:signing|webhook|private|client|app|bot|relay|master|session|encrypt(?:ion)?|decrypt(?:ion)?|auth|oauth|jwt|hmac|bearer|pat|cred(?:ential)?)[_-]?(?:key|token|secret|pass|sig))\b[ \t]*["']?[ \t]*[:=][ \t]*(?:"([A-Za-z0-9_+/\-=.]{24,1024})"|'([A-Za-z0-9_+/\-=.]{24,1024})'|([A-Za-z0-9_+/\-=.]{24,1024}))(?=[ \t]*(?:[,;})\]\r\n]|\/\/|#|$))/gi;
const uuidLiteral=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hexDigest=/^[0-9a-f]{32,128}$/i;
const codeRefLiteral=/^(?:process\.env|os\.environ|this|config|options|env|import\.meta\.env)\.[A-Za-z_$][\w$.]*$/;
const entropyPlaceholder=/\b(?:example|sample|dummy|test|fixture|placeholder|changeme|synthetic|redacted|your[_-][a-z0-9_-]*|x{4,})\b/i;
function shannonEntropy(value:string){
 const counts=new Map<string,number>();
 for(const ch of value)counts.set(ch,(counts.get(ch)??0)+1);
 let h=0;
 for(const n of counts.values()){
  const p=n/value.length;
  h-=p*Math.log2(p);
 }
 return h;
}
function isHighEntropySecret(value:string,quoted:boolean){
 if(value.length<24||value.length>1024||uuidLiteral.test(value)||hexDigest.test(value)||entropyPlaceholder.test(value))return false;
 if(!quoted&&codeRefLiteral.test(value))return false;
 const classes=(/[a-z]/.test(value)?1:0)+(/[A-Z]/.test(value)?1:0)+(/[0-9]/.test(value)?1:0)+(/[_+/=\-.]/.test(value)?1:0);
 return classes>=3&&shannonEntropy(value)>=3.8;
}
function* entropyMatches(view:string){
 for(const m of view.matchAll(entropyAssignment)){
  const quoted=m[2]!==undefined||m[3]!==undefined;
  const val=m[2]??m[3]??m[4];
  if(!val||!isHighEntropySecret(val,quoted))continue;
  const start=m.index+m[0].indexOf(m[1]);
  yield {start,length:m[0].length-(start-m.index)};
 }
}
function credentialOffset(text:string,sourceName?:string){
 const view=credentialView(text,sourceName);
 const direct=text.search(credential)===-1?-1:view.search(credential);
 if(direct>=0)return direct;
 const hit=entropyMatches(view).next().value;
 return hit?hit.start:-1;
}
export function hasCredential(text:string){
 return text.search(privateBlock)!==-1||credentialOffset(text)!==-1;
}

// A code sample can contain an ordinary 18-digit ID. Treat an explicitly
// labelled ID, or a plausible date of birth plus a valid checksum, as private.
function plausibleId(value:string,line:string){
 if(/身份证|公民身份|national[_ -]?id|identity[_ -]?number|id[_ -]?card/i.test(line))return true;
 if(!/^[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dX]$/i.test(value))return false;
 const sum=[7,9,10,5,8,4,2,1,6,3,7,9,10,5,8,4,2].reduce((n,k,i)=>n+k*Number(value[i]),0);
 return '10X98765432'[sum%11]===value[17].toUpperCase();
}
// Inspect operators before the email pattern gets a chance to consume
// adjacent arithmetic, patch markers or another matrix expression. Only
// blank the @ in this classifier view so source offsets stay unchanged.
const blender=/(?<![\w.])(?:(?:[a-zA-Z_]\w*\.){1,16}matrix_(?:world|local|basis)@[a-zA-Z_]\w*\.co(?:\.(?:x|y|z|xyz|copy|normalized))?|[a-zA-Z_]\w*@Matrix\.(?:Translation|Rotation|Scale))(?![\w.])/g;
const excerpt=/^(?:(?:[^\s:]+\.pyi?[:-])?L?\d+(?:[ \t]*[:|│>→-]|[ \t]+))?[ \t]*[+-]?[ \t]*$/i;
function sourceOperators(text:string,name:string){
 const python=/\.pyi?$/i.test(name);
 if(name&&!python||!text.includes('@')||!text.includes('matrix_')&&!text.includes('@Matrix.'))return text;
 let at=0,quote='',comment=false,shell='';
 return text.replace(blender,(part,pos)=>{
  while(at<pos){
   const ch=text[at++];
   if(comment){if(ch==='\n')comment=false;continue}
   if(quote){
    if(ch==='\\'){at++;continue}
    if(text.startsWith(quote,at-1)){at+=quote.length-1;quote=''}
    else if(ch==='\n'&&quote.length===1)quote='';
    continue
   }
   if(ch===shell){shell='';continue}
   if(ch==='#'){comment=true;continue}
   if(ch==='"'||ch==="'"){
    // A quoted Python command carries source, not a Python string.
    if(!name&&!shell&&/\b(?:python(?:[23](?:\.\d+)?)?\s+(?:-[IBu]+\s+)*-c|blender\b[^\r\n]{0,90}--python-expr)\s+$/.test(text.slice(Math.max(0,at-128),at-1))){
     shell=ch;continue
    }
    quote=text.startsWith(ch.repeat(3),at-1)?ch.repeat(3):ch;
    at+=quote.length-1;
   }
  }
  if(quote||comment)return part;
  const before=text.slice(Math.max(0,pos-260),pos).split('\n').at(-1)!.trimStart();
  const after=text.slice(pos+part.length,pos+part.length+128);
  if(/[\w.][+-]$/.test(before)&&!before.includes('@')||/^-[\w-]+\./.test(after)&&!/^-[\w.]+@/.test(after))return part;
  if(/\b(?:contact|e-?mail|author|mailto)\s*[:=]\s*$/i.test(before))return part;
  if(!python&&!excerpt.test(before)&&!/(?:[=(:,\[+*/-]|\b(?:return|yield))\s*$/.test(before)&&
     !(shell&&before.endsWith(shell)))return part;
  return part.replace('@',' ');
 });
}
function* identities(s:string,name:string,all=false){
 const view=sourceOperators(s,name);
 const license=/\b(?:copyright|spdx-filecopyrighttext|licensed under)\b|©/i;
 for(const match of view.matchAll(identity)){
  const pos=match.index,part=match[0];
  const line=s.slice(Math.max(0,pos-240),pos).split('\n').at(-1)!;
  if(!all&&part.includes('@')&&license.test(line))continue;
  if(!all&&part.length===18&&!part.includes('@')&&!plausibleId(part,line))continue;
  yield {pos,part};
 }
}
export function maskCopyIdentity(s:string,name=''){
 // A user explicitly masking an imported copy also wants licence contacts
 // and ambiguous numeric IDs removed. Automatic masking keeps those intact.
 return maskIdentities(s,name,true);
}
function maskIdentities(s:string,name:string,all:boolean){
 const fragments:string[]=[];
 let end=0;
 for(const {pos,part} of identities(s,name,all)){
  fragments.push(s.slice(end,pos),part.includes('@')?'[email]':part.length===11?'[phone]':'[id]');
  end=pos+part.length;
 }
 return end?fragments.join('')+s.slice(end):s;
}
export function locationAt(text:string,index:number){
 index=Math.max(0,index);
 const prefix=text.slice(0,index);
 let line=1;
 for(let i=0;i<prefix.length;i++)if(prefix.charCodeAt(i)===10)line++;
 return {line,column:index-prefix.lastIndexOf('\n')};
}
// Called only for material already flagged by copyFinding. Offsets are
// UTF-16 units so the local browser can highlight without parsing markup.
export function reviewRanges(text:string,file:string,limit=2048){
 const spans:{start:number,end:number}[]=[];
 let full=false;
 function add(start:number,length:number){
  if(spans.length>=limit){full=true;return false}
  spans.push({start,end:start+length});
  return true;
 }
 const homes=text.replace(addresses,x=>loopbackExample(x)?' '.repeat(x.length):x);
 const credView=credentialView(text,file);
 for(const [view,pattern] of [[homes,privateHome],[text,privateBlock],[credView,credential]] as const){
  for(const m of view.matchAll(pattern))if(!add(m.index,m[0].length))break;
  if(full)break;
 }
 if(!full)for(const {start,length} of entropyMatches(credView))if(!add(start,length))break;
 if(!full)for(const m of text.matchAll(addresses))if(!loopbackExample(m[0])&&privateTarget(m[0])&&!add(m.index,m[0].length))break;
 if(!full)for(const {pos,part} of identities(text,file))if(!add(pos,part.length))break;
 spans.sort((a,b)=>a.start-b.start||b.end-a.end);
 const merged:{start:number,end:number}[]=[];
 for(const span of spans){
  const prev=merged.at(-1);
  if(prev&&span.start<=prev.end)prev.end=Math.max(prev.end,span.end);
  else merged.push({...span});
 }
 return merged;
}
export function copyFinding(s:string,mask=false,name=''){
 const finding=<K extends string>(kind:K,offset:number)=>({kind,...locationAt(s,offset)});
 const homePos=homeOffset(s,true);
 if(homePos>=0)return finding('用户目录',homePos);
 const block=s.search(privateBlock);
 if(block>=0)return finding('私钥或证书',block);
 const secret=credentialOffset(s,name);
 if(secret>=0)return finding('凭据格式',secret);
 if(hasPrivateAddress(s,true)){
  for(const hit of s.matchAll(addresses))if(hasPrivateAddress(hit[0],true))return finding('私有地址',hit.index);
 }
 const pos=mask?-1:identities(s,name).next().value?.pos??-1;
 if(pos>=0)return finding('身份信息',pos);
}
