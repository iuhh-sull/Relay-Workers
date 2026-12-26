type Rules={include:string,ignore:string}
export type TreeScope=Rules&{files?:string[]}

// Input paths have already passed safeName. Keep a directory click distinct
// from selecting every file currently inside it, even for a one-file folder.
const pattern=(path:string)=>'/'+path.replace(/[\[\]]/g,'\\$&')
export function treeSelection({include,ignore,fixed}:Rules&{fixed:boolean}){
 let all=true
 const changes=new Map<string,boolean>()
 function reset(checked:boolean){
  changes.clear()
  all=checked
 }
 function toggle(path:string,checked:boolean,remaining?:readonly {file:string}[]){
  if(!checked&&remaining){
   if(!remaining.length)return reset(false)
   // An empty checkbox excludes future siblings too, even when the last
   // child was cleared through search. Keep this boundary until the user
   // selects the directory itself, not just all of today's children.
   for(let slash=path.lastIndexOf('/',path.length-2);slash>0;slash=path.lastIndexOf('/',slash-1)){
    const parent=path.slice(0,slash+1)
    if(remaining.some(row=>row.file.startsWith(parent)))break
    path=parent
   }
  }
  if(path.endsWith('/'))for(const prior of changes.keys()){
   if(prior.startsWith(path))changes.delete(prior)
  }
  changes.set(path,checked)
 }
 function ancestry(path:string){
  let parent=all,excluded=false
  for(let i=path.indexOf('/');i>=0&&i<path.length-1;i=path.indexOf('/',i+1)){
   const next=changes.get(path.slice(0,i+1))??parent
   if(parent&&!next)excluded=true
   parent=next
  }
  return {parent,excluded}
 }
 const covers=(path:string)=>changes.get(path)??ancestry(path).parent
 function scope(selected:readonly {file:string}[]):TreeScope{
  const exact=()=>({include,ignore,files:selected.map(row=>row.file)})
  // Never replace a pre-existing include expression with a broader directory.
  if(fixed||!selected.length||!all&&include.trim())return exact()
  const grants:string[]=[],denials:string[]=[]
  for(const [path,checked] of changes){
   // A partially restored exclusion cannot be reopened by a nested ignore
   // rule. Fall back to the precise preview, never the whole parent.
   const {parent,excluded}=ancestry(path)
   if(checked===parent)continue
   if(checked){
    if(all||excluded||!path.endsWith('/'))return exact()
    grants.push(pattern(path))
   }else denials.push(pattern(path))
  }
  if(!all&&!grants.length)return exact()
  const next={include:all?include:grants.join('\n'),ignore:[ignore,...denials].filter(Boolean).join('\n')}
  if(next.ignore.length>131072||next.include.length>131072)return exact()
  return next
 }
 return {reset,toggle,scope,covers}
}
