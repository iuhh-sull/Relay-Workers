import {zipSync,type Zippable} from 'fflate';
import {fail,safeName,type Files} from '../task-policy.js';
import {createHash} from 'node:crypto';

type Entry={file:string,bytes:number,sha256:string,status:string};
type Info={kind:'reply'|'interrupted'|'recovery',id:string,reply?:number,source:string,
 excluded?:Files['excluded'],uncertain?:boolean};

// Only explicit changes may enter the archive. Never traverse an output
// directory or include an unchanged input, a screen, a task or a test log.
export function changesArchive(info:Info,items:Entry[],load:(f:Entry)=>Buffer){
 if(!items.length||items.length>1000)fail('没有可打包的变更清单');
 const files:Zippable=Object.create(null);
 const paths=new Set<string>(),dirs=new Set<string>();
 let total=0;
 for(const item of items){
  const file=safeName(item.file);
  if(Buffer.from(file).toString()!==file||/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(file))
   fail('归档路径无法可靠显示，请逐项下载');
  if(item.status==='deleted'){
   if(item.bytes!==0||item.sha256!=='')fail('删除记录不完整');
   continue;
  }
  const key=file.normalize('NFC').toLowerCase();
  if(paths.has(key)||dirs.has(key))fail('压缩包中的文件路径冲突，请逐项下载');
  for(let i=key.indexOf('/');i!==-1;i=key.indexOf('/',i+1)){
   const parent=key.slice(0,i);
   if(paths.has(parent))fail('压缩包中的目录路径冲突，请逐项下载');
   dirs.add(parent);
  }
  paths.add(key);
  if(!['added','modified'].includes(item.status)||!Number.isSafeInteger(item.bytes)||
     item.bytes<0||item.bytes>33554432||(total+=item.bytes)>67108864)fail('归档变更信息或容量异常');
  const data=load(item);
  if(data.length!==item.bytes||createHash('sha256').update(data).digest('hex')!==item.sha256)
   fail('变更文件校验失败，请重新核对');
  files['files/'+file]=data;
 }
 const manifest={schema:1,...info,partial:info.kind!=='reply',changes:items};
 files['manifest.json']=Buffer.from(JSON.stringify(manifest,null,2)+'\n');
 // Store without recompression. This keeps CPU use bounded even for binary
 // models, and fixes timestamps so repeated exports match on the same host.
 const data=zipSync(files,{level:0,mtime:new Date(2000,0,1)});
 const name='relay-'+info.id.slice(0,8)+'-'+info.kind+'-'+info.source.slice(0,12)+'.zip';
 return {name,data,source:info.source,hash:createHash('sha256').update(data).digest('hex')};
}
