import {type Content,contentHash,smallContent} from '../permissions/file-content.js';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {dataRoot} from '../config/paths.js';
import {checkText,fail,safeName,textFile,type Files} from '../policy.js';
import {snapshot,type RecordJob} from '../state.js';

export const transferDigest=(bytes:Content|string)=>typeof bytes==='string'?createHash('sha256').update(bytes).digest('hex'):contentHash(bytes);
const limit=96000;
const manifest=z.object({artifacts:z.array(z.object({
 file:z.string(),status:z.enum(['added','modified','deleted']),bytes:z.int().min(0).max(33554432),sha256:z.string()
})).max(1000)});
type Material={file:string,bytes:number,sha256:string,status:string};
export function reviewedText(value:string){
 if(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]|\r(?!\n)/u.test(value)||Buffer.from(value).toString()!==value)
  fail('接力材料包含无法可靠预览的字符');
 return checkText(value);
}

function load(file:string,max:number){
 const st=fs.lstatSync(file);
 if(!st.isFile()||st.nlink!==1||st.size>max||fs.realpathSync.native(file)!==path.resolve(file))
  fail('接力副本路径、类型或大小异常');
 const data=fs.readFileSync(file);
 if(data.length!==st.size)fail('读取期间接力材料发生变化');
 return data;
}

// Use only the saved local snapshot and the sealed output manifest. Never
// follow a path supplied in a result, read a live working tree or apply a diff.
export function transferFiles(r:RecordJob,names:string[]=[]){
 const base=snapshot(r),entries=new Map<string,Material>();
 const aliases=new Map<string,string>();
 const alias=(file:string)=>safeName(file).normalize('NFC').toLowerCase();
 for(const [file,data] of base){
  const key=alias(file);
  if(aliases.has(key))fail('输入路径重复');
  aliases.set(key,file);
  if(data.length<=limit)entries.set(file,{file,bytes:data.length,sha256:transferDigest(data),status:'input'});
 }
 // A waiting live terminal may still show the preceding answer. Only a
 // sealed partial export belongs to the interrupted turn.
 const result=r.pid&&!r.result?.partial?undefined:r.result;
 if(result?.excluded)entries.clear();
 const turn=result?.storageTurn??((r.reply??0)+(result?.partial?1:0));
 if(!Number.isSafeInteger(turn)||turn<0)fail('成果位置无效');
 const root=path.join(dataRoot,'jobs',r.id,...(turn?['turns',String(turn)]:[]));
 if(result?.manifest_sha256){
  const raw=load(path.join(root,'manifest.json'),1024*1024);
  if(transferDigest(raw)!==result.manifest_sha256)fail('接力成果清单已发生变化');
  const {artifacts}=manifest.parse(JSON.parse(raw.toString()));
  const seen=new Set<string>();
  if(artifacts.length!==result.count)fail('成果清单数量变化');
  for(const item of artifacts){
   const {file,bytes,status,sha256}=item,key=alias(file);
   if(seen.has(key)||aliases.has(key)&&aliases.get(key)!==file||(status==='added')===base.has(file))
    fail('成果路径与原副本不一致');
   seen.add(key);
   entries.delete(file);
   if(status!=='deleted'&&bytes<=limit&&r.job.output.includes('artifacts')&&/^[a-f0-9]{64}$/.test(sha256))
    entries.set(file,item);
  }
 }else if(result?.count)fail('成果缺少可核对的清单');
 const material=(item:Material)=>{
  const {file,status,bytes,sha256}=item;
  reviewedText(file);
  const data=status==='input'?smallContent(base.get(file)!,limit):load(path.join(root,'files',file),bytes);
  if(data.length!==bytes||transferDigest(data)!==sha256)fail('接力材料已变化，请重新预览');
  const text=textFile(data);
  if(text===undefined||!Buffer.from(text).equals(data))fail('仅可选择能完整预览的 UTF-8 文本');
  return {data,text:reviewedText(text)};
 };
 const files:Files=new Map(),preview:Array<Material&{text:string}>=[];
 let total=0;
 for(const name of names){
  const item=entries.get(name);
  if(!item||files.has(name)||(total+=item.bytes)>limit)fail('文件重复、未获授权或合计超过 96000 字节');
  const {data,text}=material(item);
  files.set(name,data);preview.push({...item,text});
 }
 // List only metadata. Files are read and checked again on selection,
 // confirmation and startup, even if the list itself was cached.
 function list(){
  return [...entries.values()].filter(item=>{
   try{material(item);return true}catch{return false}
  });
 }
 return {files,preview,list};
}
