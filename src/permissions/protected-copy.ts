import {isUtf8} from 'node:buffer';
import {fail} from '../core/errors.js';
import {blockedCopyPath} from '../../shared/copy-path.js';
import {copyFinding,protectedFieldPattern,reviewRanges} from '../privacy.js';

type Digest=(text:string)=>string;
const prefix='[relay-protected-';
const limit=1024*1024;
const maxFields=128;
// Match the entire classifier hit, including the closing quote of a JSON key.
// Reject escapes, interpolation, concatenation and ambiguous multiline literals.
const assignment=new RegExp(String.raw`^${protectedFieldPattern}(["']?)[ \t]*[:=][ \t]*(["'])([^"'\\\x00-\x1f\u2028\u2029]+)\2$`,'i');

export function hasProtectedMarker(data:Buffer):boolean{
 return data.includes(prefix);
}

function decode(data:Buffer){
 if(data.length>limit||data.includes(0)||!isUtf8(data))return;
 const text=data.toString('utf8'); // preserve any BOM and exact line endings
 if(!/\r(?!\n)|[\u2028\u2029]/.test(text))return text;
}

export function maskProtected(file:string,host:Buffer,digest:Digest,known?:Set<string>):Buffer|undefined{
 if(!/\.(?:[cm]?[jt]sx?|jsonc?|py|ya?ml|toml)$/i.test(file)||blockedCopyPath(file))return;
 const text=decode(host);
 if(!text||hasProtectedMarker(host)||copyFinding(text,false,file)?.kind!=='凭据格式')return;
 const hits=reviewRanges(text,file,maxFields+1);
 if(known&&hits.length>maxFields)fail('单个文件待核对项超过 128 处，无法核对跨文件重复值，请缩小导入范围');
 if(!hits.length||hits.length>maxFields)return;
 // An otherwise unmaskable file may still contain a recognised literal.
 // Collect those before rejecting mixed syntax or same-file repetitions.
 const fields=hits.map(({start,end})=>assignment.exec(text.slice(start,end)));
 if(known)for(const field of fields)if(field&&field[3].length<=8192)known.add(field[3]);
 const toml=/\.toml$/i.test(file),yaml=/\.ya?ml$/i.test(file);
 if(toml&&/(?:"""|''')/.test(text)||yaml&&/:[ \t]*[|>]/.test(text))return;
 const parts:string[]=[],values=new Set<string>();
 let cursor=0;
 for(const [i,{start,end}] of hits.entries()){
  const match=fields[i];
  if(!match)return;
  const [,keyQuote,,value]=match;
  const keyStart=start-keyQuote.length;
  if(keyStart<0||text.slice(keyStart,start)!==keyQuote||keyStart&&/[\w$.-]/.test(text[keyStart-1]))return;
  const lineStart=text.lastIndexOf('\n',start)+1;
  const next=text.indexOf('\n',end);
  const lineEnd=next<0?text.length:next;
  if(lineEnd-lineStart>8192||!/^[ \t]*(?:[,;}]|\/\/|#|\r?$)/.test(text.slice(end,lineEnd)))return;
  if(toml||yaml){
   if(!/^(?:\uFEFF)?[ \t]*$/.test(text.slice(lineStart,keyStart))||
      !/^[ \t]*(?:#.*)?\r?$/.test(text.slice(end,lineEnd))||
      match[0].match(/[:=]/)?.[0]!==(toml?'=':':'))return;
  }
  const tag=digest(JSON.stringify(['protected-copy:1',file,i,text.slice(lineStart,lineEnd)]));
  if(!/^[0-9a-f]{64}$/.test(tag))return;
  parts.push(text.slice(cursor,end-1-value.length),prefix+tag+']');
  values.add(value);
  cursor=end-1;
 }
 parts.push(text.slice(cursor));
 // A value repeated outside its classified field must not leak via an alias.
 const visible=parts.filter((_,i)=>i%2===0).join('\0');
 for(const value of values)if(visible.includes(value))return;
 const view=parts.join('');
 if(Buffer.byteLength(view)>limit||copyFinding(view,false,file))return;
 return Buffer.from(view);
}

// Only ignore complete, single-line imports and whole comment/blank lines.
// Other statements still anchor the protected assignment in its original
// scope, including TOML tables and YAML parents/indentation.
// Parse comma-separated bindings one at a time. Do not backtrack over
// repeated lists or accept trailing comments, expressions or continuations.
const jsImport=/^import[ \t]+(?:(type[ \t]+)?(?:([a-zA-Z_$][\w$]*[ \t]*,[ \t]*)?\{([^{}]*)\}|[a-zA-Z_$][\w$]*|\*[ \t]+as[ \t]+[a-zA-Z_$][\w$]*)[ \t]+from[ \t]+)?(["'])[\w./@:-]+\4[ \t]*;?$/;
const jsBinding=/^[a-zA-Z_$][\w$]*(?:[ \t]+as[ \t]+[a-zA-Z_$][\w$]*)?$/;
function scriptImport(file:string,line:string){
 const match=jsImport.exec(line);
 if(!match)return false;
 const [,typeOnly,mixed,names]=match,ts=/\.[cm]?tsx?$/i.test(file);
 if(typeOnly&&(!ts||mixed))return false;
 if(!names?.trim())return true;
 return names.trim().replace(/,$/,'').split(',').every(part=>{
  const name=part.trim();
  return jsBinding.test(name)||ts&&!typeOnly&&/^type[ \t]/.test(name)&&jsBinding.test(name.slice(4).trimStart());
 });
}
const pythonImport=/^(?:from[ \t]+(\.+|\.*[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)[ \t]+)?import[ \t]+/;
const pythonBinding=/^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*(?:[ \t]+as[ \t]+[a-zA-Z_]\w*)?$/;
function moduleImport(line:string){
 const match=pythonImport.exec(line);
 return !!match&&line.slice(match[0].length).split(',').every(part=>
  (!match[1]||!part.includes('.'))&&pythonBinding.test(part.trim()));
}
// A line that looks like a comment or a string assignment may itself
// be inside a block comment, template or multiline string. Such delimiters
// are anchors: they must be present in both copies, unchanged and in order.
const boundary=/\*\/|\x60|\$\{|"""|'''|\\\r?$/;
function skippable(file:string,line:string){
 if(line.includes(prefix)||boundary.test(line))return false;
 const s=line.trim();
 if(!s)return true;
 if(/\.py$/i.test(file))return s.startsWith('#')||s.length<=8192&&moduleImport(s);
 if(/\.(?:toml|ya?ml)$/i.test(file))return s.startsWith('#');
 if(/\.json$/i.test(file))return false;
 return s.startsWith('//')||s.length<=8192&&!/\.jsonc$/i.test(file)&&scriptImport(file,s);
}
// Preserve ordinary scalar edits around a marker, never a change of key or scope.
const scalar=/^([ \t]*(?:(?:export +)?(?:const|let|var) +)?["']?[\w$.-]+["']?[ \t]*[:=])[ \t]*(?:-?\d+(?:\.\d+)?|true|false|null|"[^"\\]*"|'[^'\\]*')([;,]?[ \t]*\r?)$/;
function sameContext(before:string,after:string){
 if(before===after)return true;
 if(boundary.test(before)||boundary.test(after))return false;
 const a=scalar.exec(before),b=scalar.exec(after);
 return !!a&&!!b&&a[1]===b[1]&&a[2]===b[2];
}

export function restoreProtected(file:string,host:Buffer,edited:Buffer,digest:Digest):Buffer|undefined{
 const text=decode(edited);
 if(!text||!hasProtectedMarker(edited)||copyFinding(text,false,file))return;
 const base=maskProtected(file,host,digest);
 if(!base)return;
 const original=host.toString('utf8').split('\n'),expected=base.toString('utf8').split('\n'),lines=text.split('\n');
 // Each tagged line must still match in full and in order. Restore only
 // from this file's current host copy, then re-mask to verify every byte.
 const last=expected.findLastIndex(line=>line.includes(prefix));
 let j=0;
 for(let i=0;i<=last;i++){
  if(skippable(file,expected[i]))continue;
  while(j<lines.length&&skippable(file,lines[j]))j++;
  if(j===lines.length)return;
  if(expected[i].includes(prefix)){
   if(lines[j]!==expected[i])return;
   lines[j]=original[i];
  }else if(!sameContext(expected[i],lines[j]))return;
  j++;
 }
 const restored=Buffer.from(lines.join('\n'));
 if(maskProtected(file,restored,digest)?.equals(edited))return restored;
}
