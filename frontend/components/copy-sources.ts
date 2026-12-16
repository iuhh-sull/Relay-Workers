import {blockedCopyPath} from '../../shared/copy-path.js'
import {CopyIgnore,readRule,ruleFile} from '../../shared/copy-ignore.js'

type Source={original:string,open:()=>Promise<File>}
export type Candidate={file:File,original:string,relative:string,path:string,checked:boolean,root:string,policy:CopyIgnore}
type Batch={accepted:Candidate[],loaded:number,excluded:number,loose?:CopyIgnore}
const parent=(s:string)=>s.slice(0,s.lastIndexOf('/')+1)
const empty=():Batch=>({accepted:[],loaded:0,excluded:0})

export async function localRules(file:File){
 if(file.size>1048576)throw Error('忽略文件超过 1 MiB')
 return readRule(new Uint8Array(await file.arrayBuffer()))
}

// Native file pickers expose a flat FileList. Dragged directories expose
// entries in pages. Both routes register parent rules before child rules and
// never open ordinary file contents here.
async function collect(batch:Batch,root:string,policy:CopyIgnore,sources:Source[]){
 const rules=sources.filter(x=>ruleFile(x.original.split('/').at(-1)!))
 rules.sort((a,b)=>parent(a.original).length-parent(b.original).length)
 for(const src of rules){
  const dir=parent(src.original.slice(root.length))
  if(dir&&(blockedCopyPath(dir.slice(0,-1))||policy.excludes(dir.slice(0,-1),true)))continue
  const file=await src.open()
  policy.add(dir,ruleFile(file.name)!,await localRules(file))
  batch.loaded++
 }
 for(const {original,open} of sources){
  const relative=original.slice(root.length)
  if(blockedCopyPath(original)||policy.excludes(relative)){
   batch.excluded++
   continue
  }
  const file=await open()
  if(file.name!==relative.split('/').at(-1))throw Error('文件名发生变化')
  batch.accepted.push({file,original,relative,root,path:root?original:'',checked:true,policy})
 }
}

export async function pickedFiles(files:File[]){
 const groups=new Map<string,Source[]>()
 for(const file of files){
  const original=file.webkitRelativePath||file.name
  const root=original.slice(0,original.indexOf('/')+1)
  if(!groups.has(root))groups.set(root,[])
  groups.get(root)!.push({original,open:async()=>file})
 }
 const batch=empty(),reserved=new CopyIgnore()
 for(const [root,group] of groups){
  if(root&&reserved.excludes(root.slice(0,-1),true)){batch.excluded+=group.length;continue}
  const policy=new CopyIgnore(),prior=batch.loaded
  await collect(batch,root,policy,group)
  // A loose ignore file has no parent directory in the browser. Apply it
  // to the whole selection, including files chosen before or after it.
  if(!root&&batch.loaded>prior)batch.loose=policy
 }
 return batch
}

async function scan(batch:Batch,dir:FileSystemDirectoryEntry,root:string,relative:string,policy:CopyIgnore){
 const reader=dir.createReader()
 const files:Source[]=[],folders:FileSystemDirectoryEntry[]=[]
 for(;;){
  const chunk=await new Promise<FileSystemEntry[]>((ok,fail)=>reader.readEntries(ok,fail))
  if(!chunk.length)break
  for(const entry of chunk){
   if(entry.isDirectory)folders.push(entry as FileSystemDirectoryEntry)
   else if(entry.isFile)files.push({original:root+relative+entry.name,
    open:()=>new Promise<File>((ok,fail)=>(entry as FileSystemFileEntry).file(ok,fail))})
   else throw Error('无法获取目录项')
  }
 }
 await collect(batch,root,policy,files)
 for(const sub of folders){
  const name=relative+sub.name
  if(blockedCopyPath(root+name)||policy.excludes(name,true)){batch.excluded++;continue}
  await scan(batch,sub,root,name+'/',policy)
 }
}

export async function droppedFiles(data:DataTransfer){
 // Capture all handles synchronously, while the drop event still grants access.
 const folders:FileSystemDirectoryEntry[]=[],files:File[]=[]
 for(const item of Array.from(data.items)){
  if(item.kind!=='file')continue
  const entry=item.webkitGetAsEntry?.()
  if(entry?.isDirectory)folders.push(entry as FileSystemDirectoryEntry)
  else{
   const file=item.getAsFile()
   if(!file)throw Error('无法读取拖放项')
   files.push(file)
  }
 }
 const batch=await pickedFiles(files)
 for(const dir of folders){
  const policy=new CopyIgnore()
  if(blockedCopyPath(dir.name)||policy.excludes(dir.name,true)){batch.excluded++;continue}
  await scan(batch,dir,dir.name+'/','',policy)
 }
 return batch
}
