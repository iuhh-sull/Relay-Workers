import {WorkerError} from '../core/errors.js';
import {hasPrivateAddress} from '../privacy.js';
import {textWarning,type CopyFinding} from './copy-report.js';

export function isBinaryAsset(file:string):boolean{
 return /\.(?:png|jpe?g|webp|ico|pyd|wav|ogg|mp3|mp4|glb|blend|stl|pdf|bin|zip|pak|dds)$/i.test(file);
}

// Large assets arrive in overlapping byte windows. Look for complete markers
// without treating arbitrary pixel bytes as email, phone or assignment syntax.
const keyBlock=/-----BEGIN (?:[A-Z0-9]+ )*(?:PRIVATE KEY|CERTIFICATE)-----/i;
const token=/\b(?:sk[-_]|pk_(?:live|test|prod|secret)_|gh[pousr]_|github_pat_|hf_)[\w-]{10}|(?:AKIA|ASIA)[A-Z0-9]{16}|\bBearer[ \t]+[a-z0-9._~+/-]{8}|https?:\/\/[^\s/@\0]{1,256}:[^\s/@\0]{1,256}@/i;
const home=/(?:[a-z]:[\\/]+(?:users|documents and settings)[\\/]+|\/(?:home|users)[\\/]+)[^\\/\x00-\x20<>"']/i;
const contact=/\b(?:contact|e-?mail|phone|mobile)["']?[ \t]*[:=][ \t]*["']?(?:[\w.+-]{1,64}@[\w.-]{1,253}\.[a-z]{2,}|1[3-9]\d{9}\b)/i;

export class BinaryFinding extends WorkerError{
 constructor(readonly kind:'unsupported'){super('不支持的二进制输入')}
}
// Existing artifacts can use other binary formats. New imports separately
// enforce the supported asset types before accepting a non-text file.
export function checkBinary(data:Buffer,file:string):CopyFinding|undefined{
 const bytes=data.toString('latin1');
 if(!isBinaryAsset(file))return textWarning(bytes,file);
 if(keyBlock.test(bytes)||token.test(bytes))return {file,reason:'credentials'};
 if(home.test(bytes)||hasPrivateAddress(bytes))return {file,reason:'private_address'};
 if(contact.test(bytes))return {file,reason:'identity'};
}

// A warning never short-circuits the iterator. The last iteration finishes
// authentication of a stored snapshot or verifies the live file descriptor.
export function scanChunks(file:string,chunks:Iterable<Buffer>,onChunk?:(part:Buffer)=>void,
 options:{stored?:boolean,mask?:boolean}={}){
 const media=isBinaryAsset(file),decoder=new TextDecoder('utf-8',{fatal:true});
 let bytes:Buffer=Buffer.alloc(0),tail='',text=true,line=1,column=1;
 let binaryHit:CopyFinding|undefined,textHit:CopyFinding|undefined;
 for(const part of chunks){
  onChunk?.(part);
  let decoded='';
  if(text)try{if(part.includes(0))text=false;else decoded=decoder.decode(part,{stream:true})}catch{text=false}
  if(!binaryHit&&(media||options.stored&&!text)){
   const window=bytes.length?Buffer.concat([bytes,part]):part;
   binaryHit=checkBinary(window,file);
   bytes=window.subarray(-8192);
  }
  if(!text||textHit)continue;
  const window=tail+decoded;
  textHit=textWarning(window,file,options.mask);
  if(textHit){
   if(textHit.line===1)textHit.column!+=column-1;
   textHit.line!+=line-1;
   continue;
  }
  const removed=Math.max(0,window.length-8192);
  for(let i=0;i<removed;i++){
   if(window.charCodeAt(i)===10){line++;column=1}else column++;
  }
  tail=window.slice(removed);
 }
 if(text)try{decoder.decode()}catch{text=false}
 if(!text&&!media&&!options.stored)throw new BinaryFinding('unsupported');
 return {text,warning:text?textHit:binaryHit??(!media?textHit:undefined)};
}
