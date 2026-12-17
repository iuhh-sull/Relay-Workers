import type {Candidate} from './copy-sources.js'

const one=32*1024*1024,total=64*1024*1024,max=500
export const projectNote=(name:string)=>/^(?:agents|memory|skill|rules)\.md$|\.rules$/i.test(name)
const asset=/\.(?:blend\d*|gl[bt]f?|stl|obj|fbx|png|jpe?g|tiff?|exr|webp|mp[34]|wav|ogg|mov|bin|pdf|zip|pak|dds)$/i
const rank=({file}:Candidate)=>projectNote(file.name)?0:asset.test(file.name)?2:1
export function overLimit(visible:Candidate[]){
 let bytes=0
 return visible.length>max||visible.some(({file,checked})=>checked&&(file.size>one||(bytes+=file.size)>total))
}

// Keep project notes and source ahead of bulky assets. Stable ties preserve
// selection order. Never read the bodies of excluded files to make this plan.
export function skipExcess(visible:Candidate[]){
 let bytes=0,count=0
 const skipped=new Set<Candidate>()
 const order=visible.filter(row=>row.checked).sort((a,b)=>rank(a)-rank(b)||a.file.size-b.file.size)
 for(const row of order){
  if(count===max||row.file.size>one||bytes+row.file.size>total)skipped.add(row)
  else{bytes+=row.file.size;count++}
 }
 // Unchecked rows stay unchecked. Keep the remaining review list within
 // the display limit even for selections with many manual exclusions.
 for(const row of visible){
  if(visible.length-skipped.size<=max)break
  if(!row.checked)skipped.add(row)
 }
 return skipped
}

export function skippedRules(skipped:ReadonlySet<Candidate>){
 // Paths in a downloaded file are relative to the original project root.
 // Escape gitignore glob characters, so e.g. [1] is a literal filename.
 return [...new Set([...skipped].map(row=>'/'+row.relative.replace(/([\\[\]?*])/g,'\\$1')))].sort().join('\n')+'\n'
}
