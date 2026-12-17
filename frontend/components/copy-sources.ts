import {blockedCopyPath} from '../../shared/copy-path.js'
import {CopyIgnore,readRule,ruleFile} from '../../shared/copy-ignore.js'

type Source={original:string,open:()=>Promise<File>}
export type Candidate={file:File,original:string,relative:string,path:string,checked:boolean,root:string,policy:CopyIgnore}
type Batch={accepted:Candidate[],loaded:number,excluded:number,loose?:CopyIgnore,unreadable:number,unreadableFolders:number,ruleFailures:number}
const parent=(s:string)=>s.slice(0,s.lastIndexOf('/')+1)
const empty=():Batch=>({accepted:[],loaded:0,excluded:0,unreadable:0,unreadableFolders:0,ruleFailures:0})

export async function localRules(file:File){
 if(file.size>1048576)throw Error('忽略文件超过 1 MiB')
 return readRule(new Uint8Array(await file.arrayBuffer()))
}

// Native file pickers expose a flat FileList. Dragged directories expose
// entries in pages. Both routes register parent rules before child rules and
// never open ordinary file contents here.
async function collect(batch:Batch,root:string,policy:CopyIgnore,sources:Source[],progress?:(done:number)=>void){
 const blocked=new Set<string>()
 const unavailable=(dir:string)=>{
  while(dir){
   if(blocked.has(dir))return true
   dir=parent(dir.slice(0,-1))
  }
  return blocked.has('')
 }
 const rules=sources.filter(x=>ruleFile(x.original.split('/').at(-1)!))
 rules.sort((a,b)=>parent(a.original).length-parent(b.original).length)
 for(const src of rules){
  const dir=parent(src.original.slice(root.length))
  if(unavailable(dir)||dir&&(blockedCopyPath((root+dir).slice(0,-1),true)||policy.excludes(dir.slice(0,-1),true)))continue
  try{
   const file=await src.open()
   if(file.name!==src.original.split('/').at(-1))throw Error('文件名发生变化')
   policy.add(dir,ruleFile(file.name)!,await localRules(file))
   batch.loaded++
  }catch(error){
   // A loose rule covers the whole selection and has no subtree to exclude.
   if(!root)throw error
   blocked.add(dir)
   batch.ruleFailures++
  }
 }
 for(const [index,{original,open}] of sources.entries()){
  if(progress&&index%128===0){
   progress(batch.accepted.length+batch.excluded)
   // FileList entries can resolve synchronously for thousands of files.
   // Periodically allow input events and progress repaints to run.
   if(index)await new Promise(resolve=>setTimeout(resolve,0))
  }
  const relative=original.slice(root.length)
  if(unavailable(parent(relative))||blockedCopyPath(original)||policy.excludes(relative)){
   batch.excluded++
   continue
  }
  try{
   const file=await open()
   if(file.name!==relative.split('/').at(-1))throw Error('文件名发生变化')
   batch.accepted.push({file,original,relative,root,path:root?original:'',checked:true,policy})
  }catch{batch.excluded++;batch.unreadable++}
 }
 return !blocked.size
}

export async function pickedFiles(files:File[],progress?:(done:number,total:number)=>void){
 const groups=new Map<string,Source[]>()
 for(const file of files){
  const original=file.webkitRelativePath||file.name
  const root=original.slice(0,original.indexOf('/')+1)
  if(!groups.has(root))groups.set(root,[])
  groups.get(root)!.push({original,open:async()=>file})
 }
 const batch=empty(),reserved=new CopyIgnore()
 for(const [root,group] of groups){
  if(root&&(blockedCopyPath(root.slice(0,-1),true)||reserved.excludes(root.slice(0,-1),true))){batch.excluded+=group.length;continue}
  const policy=new CopyIgnore(),prior=batch.loaded
  await collect(batch,root,policy,group,progress?done=>progress(done,files.length):undefined)
  // A loose ignore file has no parent directory in the browser. Apply it
  // to the whole selection, including files chosen before or after it.
  if(!root&&batch.loaded>prior)batch.loose=policy
 }
 progress?.(files.length,files.length)
 return batch
}

async function scan(batch:Batch,dir:FileSystemDirectoryEntry,root:string,relative:string,policy:CopyIgnore){
 const files:Source[]=[],folders:FileSystemDirectoryEntry[]=[]
 try{
  const reader=dir.createReader()
  for(;;){
   const chunk=await new Promise<FileSystemEntry[]>((ok,fail)=>reader.readEntries(ok,fail))
   if(!chunk.length)break
   for(const entry of chunk){
    if(entry.isDirectory)folders.push(entry as FileSystemDirectoryEntry)
    else if(entry.isFile)files.push({original:root+relative+entry.name,
     open:()=>new Promise<File>((ok,fail)=>(entry as FileSystemFileEntry).file(ok,fail))})
    else if(ruleFile(entry.name))throw Error('无法读取目录规则')
    else{batch.excluded++;batch.unreadable++}
   }
  }
 }catch{
  // Later pages might contain ignore rules. Do not retain a partial listing.
  batch.excluded++;batch.unreadableFolders++
  return
 }
 if(!await collect(batch,root,policy,files))return
 for(const sub of folders){
  const name=relative+sub.name
  if(blockedCopyPath(root+name,true)||policy.excludes(name,true)){batch.excluded++;continue}
  await scan(batch,sub,root,name+'/',policy)
 }
}

export async function droppedFiles(data:DataTransfer){
 // Capture all handles synchronously, while the drop event still grants access.
 const folders:FileSystemDirectoryEntry[]=[],files:File[]=[]
 let unreadable=0
 for(const item of Array.from(data.items)){
  if(item.kind!=='file')continue
  let entry:FileSystemEntry|null|undefined
  try{entry=item.webkitGetAsEntry?.()}catch{unreadable++;continue}
  if(entry?.isDirectory)folders.push(entry as FileSystemDirectoryEntry)
  else{
   try{
    const file=item.getAsFile()
    if(!file||entry&&entry.name!==file.name)throw Error('无法读取拖放项')
    files.push(file)
   }catch(error){
    if(entry&&ruleFile(entry.name))throw error
    unreadable++
   }
  }
 }
 const batch=await pickedFiles(files)
 batch.excluded+=unreadable
 batch.unreadable+=unreadable
 for(const dir of folders){
  const policy=new CopyIgnore()
  if(blockedCopyPath(dir.name,true)||policy.excludes(dir.name,true)){batch.excluded++;continue}
  await scan(batch,dir,dir.name+'/','',policy)
 }
 return batch
}
