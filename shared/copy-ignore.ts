import ignore from 'ignore'
import {blockedCopyPath} from './copy-path.js'

export const ruleFiles=['.gitignore','.relayignore','.relayprivacy'] as const
export type RuleFile=typeof ruleFiles[number]
export function ruleFile(leaf:string){
 return ruleFiles.find(name=>leaf.toLowerCase()===name)
}
export function readRule(bytes:Uint8Array){
 const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes)
 if(text.includes('\0'))throw Error('忽略文件必须是 UTF-8 文本')
 return text
}
// Policies are relative to their own directory. A rule from a second source
// cannot cancel a protection in another one. Never visit excluded parents.
type Matcher=ReturnType<typeof ignore>
export class CopyIgnore {
 private rules=new Map<string,Partial<Record<RuleFile,Matcher>>>()
 private directories=new Map<string,boolean>()
 private extra:Matcher
 constructor(patterns=''){
  this.extra=ignore().add(patterns)
 }
 add(dir:string,name:RuleFile,text:string){
  const group=this.rules.get(dir)??{}
  if(group[name])throw Error('同一目录出现重复忽略文件')
  group[name]=ignore().add(text)
  this.rules.set(dir,group)
  this.directories.clear()
 }
 excludes(path:string,directory=false):boolean{
  if(!path||path.includes('\\')||path.includes('\0')||/(^|\/)\.{0,2}(\/|$)/.test(path))
   throw Error('请核对副本相对路径')
  const slash=path.lastIndexOf('/'),leaf=path.slice(slash+1)
  // Skip non-skill siblings before a bundle reader opens them. A direct
  // request for the same path is still rejected by safeName.
  if(/(?:^|\/)\.agents(?:\/|$)/.test(path)&&blockedCopyPath(path,directory))return true
  if(ruleFile(leaf)||/^(?:\.git|\.hg|\.svn|node_modules|\.env(?:\..*)?)$/i.test(leaf))return true
  if(directory&&this.directories.has(path))return this.directories.get(path)!
  const excluded=slash>=0&&this.excludes(path.slice(0,slash),true)||this.match(path,directory)
  if(directory)this.directories.set(path,excluded)
  return excluded
 }
 private match(path:string,directory:boolean){
  const full=path+(directory?'/':'')
  if(this.extra.ignores(full))return true
  let git=false,relay=false,privacy=false
  for(let start=0;start>=0;){
   const group=this.rules.get(path.slice(0,start))
   if(group){
    const relative=full.slice(start)
    const g=group['.gitignore']?.test(relative),r=group['.relayignore']?.test(relative)
    const p=group['.relayprivacy']?.test(relative)
    if(p?.ignored||p?.unignored)privacy=p.ignored
    if(g?.ignored||g?.unignored)git=g.ignored
    if(r?.ignored||r?.unignored)relay=r.ignored
   }
   const slash=path.indexOf('/',start)
   start=slash<0?-1:slash+1
  }
  return git||relay||privacy
 }
}
