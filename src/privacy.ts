import ipaddr from 'ipaddr.js';
import {find as links} from 'linkifyjs';

// Classification is based on the transport envelope and granted capabilities,
// never on an origin label asserted by a model or by a web page.
type Source='公开检索结果'|'公开模型历史'|'文件或工具输出'|'任务输入'|'模型历史'|'协议字段'|'本地指令';
const identityFinding='请核对身份信息与代码语义';
type Finding={source:Source,kind:string,action:'阻断',line?:number,column?:number};
const token=/(?<![a-z0-9_])(?:sk-[a-z0-9_-]{18,}|(?:ghp|gho|ghs|hf|github_pat)_[a-z0-9_]{24,})(?![a-z0-9_-])/gi;
const pem=/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
const home=/[a-z]:[\\/]+users[\\/]+[^\\/\r\n<>\s]+/i;
const opaque=new Set(['id','call_id','encrypted_content','prompt_cache_key','item_id','previous_response_id']);
const field=/^(?:api[_-]?key|authorization|cookie|password|secret|access[_-]?token)$/i;
const control=/[\x00-\x08\x0b-\x1f\x7f]/g;
const norm=(s:string)=>s.replace(/[\\/]+/g,'/').toLowerCase();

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
   if(src==='文件或工具输出'){
    // The CLI wraps MCP content in JSON and read_file returns a JSON
    // string inside it. Inspect the decoded text without rewriting the wire.
    const content=boxContent(x);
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
   if(tool&&typeof item==='object'){
    for(const name of Object.keys(item)){
     if(key&&name.includes(key)){record('协议字段','当前站点的实际凭据','阻断');break}
     item[name]=visit(item[name],name==='output'?(publicOnly?'公开检索结果':'文件或工具输出'):'协议字段',name)
    }
   }else req.input[i]=visit(item,source)
  })
 }
 return {blocked,findings}
}

function boxContent(value:string):unknown{
 if(!value.startsWith('{"content":[')&&!value.startsWith('"'))return;
 try{
  const data=JSON.parse(value);
  if(typeof data==='string')return data;
  if(!Array.isArray(data?.content)||!data.content.every((v:any)=>v?.type==='text'&&typeof v.text==='string'))return;
  // Do not discard fields, duplicate JSON keys or arbitrary objects.
  if(JSON.stringify(data)!==value||Object.keys(data).some(k=>k!=='content'&&k!=='isError')||
     data.content.some((v:any)=>Object.keys(v).some(k=>k!=='type'&&k!=='text')))return;
  return data;
 }catch{return}
}

// A failed local operation can still have a valid receipt. Keep its call id
// and the other results, withhold the risky payload, then scan the final wire
// request in full. No substitution in the on-disk file, code or receipt.
export function outboundPayload(req:any,publicOnly:boolean,key:string,profile=''){
 const filtered:{source:Source,kind:string,action:'已局部遮蔽'|'已省略本项',line?:number,column?:number}[]=[];
 if(!publicOnly&&Array.isArray(req.input))for(const item of req.input){
  if(!['function_call_output','custom_tool_call_output'].includes(item?.type)||
      typeof item?.call_id!=='string'||!item.call_id||item.output==null)continue;
  const probe=(output:unknown)=>inspectPayload({input:[{type:item.type,output}]},false,key,profile);
  const check=probe(item.output);
  if(!check.blocked)continue;
  const {source,kind,line,column}=check.findings[0];
  const sample=typeof item.output==='string'?item.output:'';
  const finding=sample?copyFinding(sample):undefined;
  const location=line?{line,column}:finding?{line:finding.line,column:finding.column}:key&&sample.includes(key)?locationAt(sample,sample.indexOf(key)):{};
  // Only display text can be partially masked. Don't silently edit source
  // text that contains authentication data, private paths or provider keys.
  if(typeof item.output==='string'&&kind===identityFinding){
   const masked=maskCopyIdentity(item.output);
   if(!probe(masked).blocked){
    item.output='[本机已局部遮蔽身份信息，勿当作原始文件] '+masked;
    filtered.push({source,kind,...location,action:'已局部遮蔽'});continue
   }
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
const credential=/(?<![a-z0-9_])(?:sk|pk|ghp|gho|ghs|github_pat|hf)[_-][\w-]{10,}|\bAKIA[A-Z0-9]{16}\b|\bBearer\s+[^\s"',;]+|https?:\/\/[^\s/@]+:[^\s/@]+@[^\s/]+|(?:authorization|cookie|password|passwd|api[_-]?key|secret|(?:access|refresh|id)[_-]?token)(?!\s*:\s*(?:string|number|boolean|unknown|never|null|undefined)\s*[,;})])\s*["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n]+)/gi;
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
const placeholder=/\b(?:api[_-]?key|password|passwd|secret|(?:access|refresh|id)[_-]?token)["']?[ \t]*[:=][ \t]*(?:""|''|\[redacted\]|"\[redacted\]"|'\[redacted\]'|process\.env\.[a-z_][a-z0-9_]*|(?:os\.environ|process\.env)\[[ \t]*["'][a-z_][a-z0-9_]*["'][ \t]*\]|(?:os\.getenv|os\.environ\.get)\([ \t]*(?:"[a-z_][a-z0-9_]*"|'[a-z_][a-z0-9_]*')[ \t]*\))(?=[ \t]*(?:[,;})\]\r\n]|\/\/|#|$))/gi;
const shortColumn=/\b(?:sk|pk)_(?!(?:live|test|prod|secret)_)[a-z]{2,8}_[a-z]{2,8}\b(?!-)/g;
function credentialOffset(text:string){
 if(text.search(credential)===-1)return -1;
 const blank=(v:string)=>' '.repeat(v.length);
 return text.replace(placeholder,blank).replace(shortColumn,blank).search(credential);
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
function identityInCopy(s:string){
 const license=/\b(?:copyright|spdx-filecopyrighttext|licensed under)\b|©/i;
 for(const match of s.matchAll(identity)){
  const pos=match.index,part=match[0];
  const line=s.slice(Math.max(0,pos-240),pos).split('\n').at(-1)!;
  if(part.includes('@')&&license.test(line))continue;
  if(part.length===18&&!part.includes('@')&&!plausibleId(part,line))continue;
  return pos;
 }
 return -1;
}
export function maskCopyIdentity(s:string){
 return s.replace(identity,m=>m.includes('@')?'[email]':m.length===11?'[phone]':'[id]');
}
export function locationAt(text:string,index:number){
 index=Math.max(0,index);
 const prefix=text.slice(0,index);
 let line=1;
 for(let i=0;i<prefix.length;i++)if(prefix.charCodeAt(i)===10)line++;
 return {line,column:index-prefix.lastIndexOf('\n')};
}
export function copyFinding(s:string,mask=false){
 const finding=(kind:string,offset:number)=>({kind,...locationAt(s,offset)});
 const homePos=homeOffset(s,true);
 if(homePos>=0)return finding('用户目录',homePos);
 const block=s.search(privateBlock);
 if(block>=0)return finding('私钥或证书',block);
 const secret=credentialOffset(s);
 if(secret>=0)return finding('凭据格式',secret);
 if(hasPrivateAddress(s,true)){
  for(const hit of s.matchAll(addresses))if(hasPrivateAddress(hit[0],true))return finding('私有地址',hit.index);
 }
 const pos=mask?-1:identityInCopy(s);
 if(pos>=0)return finding('身份信息',pos);
}
