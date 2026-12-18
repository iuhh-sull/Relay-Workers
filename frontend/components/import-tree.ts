import {canonicalManifest,type ManifestRow} from '../../shared/copy-manifest.js'
import {locale} from './i18n.js'
import {escapeHTML as e} from './readable.js'
import type {ProjectPreview} from './workspace-view.js'

const tr=(zh:string,en:string)=>locale()==='en'?en:zh
const amount=(n:number)=>n>=2**30?(n/2**30).toFixed(2)+' GiB':n>=2**20?(n/2**20).toFixed(1)+' MiB':
 n>=1024?(n/1024).toFixed(1)+' KiB':n+' B'
async function hash(rows:ManifestRow[]){
 const data=new TextEncoder().encode(canonicalManifest(rows))
 const bytes=new Uint8Array(await crypto.subtle.digest('SHA-256',data))
 return Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('')
}
export function treeMarkup(){
 return `<details class="importTree"><summary>${tr('勾选文件和目录','Choose files and folders')} · <b id="treeCount"></b></summary>
  <div class="wrap"><button type="button" id="treeAll">${tr('全选','Select all')}</button>
   <button type="button" id="treeNone">${tr('全不选','Clear')}</button>
   <input type="search" id="treeQuery" placeholder="${tr('按相对路径筛选','Filter by relative path')}" aria-label="${tr('筛选文件','Filter files')}"></div>
  <small>${tr('更改勾选会把授权固定为选中的文件。清单内没有的文件不会自动同步。','Changing the selection restricts access to these files and disables automatic additions.')}</small>
  <nav id="treePath"></nav><div id="treeRows"></div><div class="wrap" id="treePages"></div></details>`
}
type Row={key:string,folder:boolean,indices:number[],bytes:number}
// Only render the current directory or a page of matches. Keep names and
// selections in memory, never mount a node for every item in a large source.
export function mountImportTree(root:HTMLElement,p:ProjectPreview,changed:(chosen:string[])=>void){
 if(!p.manifest)return
 const data=p.manifest
 const find=<T extends HTMLElement=HTMLElement>(id:string)=>root.querySelector<T>('#'+id)!
 const checks=new Set(data.map((_,i)=>i))
 const query=find<HTMLInputElement>('treeQuery'),pageSize=70
 let prefix='',page=0,dirty=false
 const selected=()=>data.filter((_,i)=>checks.has(i))
 const refresh=()=>{
  const included=selected(),bytes=included.reduce((n,v)=>n+v.bytes,0)
  const text=checks.size+tr(' 个文件 · ',' files · ')+amount(bytes)
  find('treeCount').textContent=text
  const title=root.querySelector<HTMLElement>('.workPreviewHead b')
  if(title)title.textContent=text
  if(dirty)changed(included.map(x=>x.file))
 }
 function draw(){
  const text=query.value.trim().toLowerCase()
  const children=new Map<string,Row>()
  data.forEach(({file,bytes},i)=>{
   if(text?!file.toLowerCase().includes(text):!file.startsWith(prefix))return
   const part=text?file:file.slice(prefix.length),slash=text?-1:part.indexOf('/')
   const key=slash<0?part:part.slice(0,slash+1)
   let row=children.get(key)
   if(!row)children.set(key,row={key,folder:slash>=0,indices:[],bytes:0})
   row.indices.push(i);row.bytes+=bytes
  })
  const rows=[...children.values()].sort((a,b)=>Number(b.folder)-Number(a.folder)||a.key.localeCompare(b.key))
  const shown=rows.slice(page*pageSize,page*pageSize+pageSize)
  find('treePath').innerHTML=text?e(tr('匹配项','Matches')+' · '+rows.length):
    (prefix?'<button type="button" id="treeUp">↑ '+tr('上一级','Up')+'</button> ':'')+'<code data-user-content>/'+e(prefix)+'</code>'
  if(!text&&prefix)find('treeUp').onclick=()=>{prefix=prefix.replace(/[^/]+\/$/,'');page=0;draw()}
  const list=find('treeRows')
  list.innerHTML=shown.map(({key,folder,indices,bytes},i)=>`<div class="importRow">
   <input type="checkbox" aria-label="${e(key)}" data-index="${i}">
   ${folder?`<button type="button" data-folder="${i}" data-user-content>${e(key)} · ${indices.length}</button>`:
   `<code data-user-content title="SHA-256 · ${e(data[indices[0]].sha256)}">${e(key)}</code>`}
   <small>${amount(bytes)}</small></div>`).join('')||'<p>'+tr('没有匹配的文件','No matching files')+'</p>'
  for(const box of list.querySelectorAll<HTMLInputElement>('[data-index]')){
   const row=shown[Number(box.dataset.index)],selected=row.indices.filter(i=>checks.has(i)).length
   box.checked=selected===row.indices.length
   box.indeterminate=selected>0&&!box.checked
   box.onchange=()=>{
    for(const i of row.indices)if(box.checked)checks.add(i);else checks.delete(i)
    dirty=true;refresh()
   }
  }
  for(const button of list.querySelectorAll<HTMLButtonElement>('[data-folder]')){
   button.onclick=()=>{prefix+=shown[Number(button.dataset.folder)].key;page=0;draw()}
  }
  const pages=find('treePages')
  pages.innerHTML=rows.length>pageSize?`<button type="button" ${!page?'disabled':''}>‹</button>
   ${page+1} / ${Math.ceil(rows.length/pageSize)}<button type="button" ${rows.length<=(page+1)*pageSize?'disabled':''}>›</button>`:''
  for(const [index,button] of pages.querySelectorAll('button').entries())button.onclick=()=>{page+=index?1:-1;draw()}
 }
 query.oninput=()=>{page=0;draw()}
 find('treeAll').onclick=()=>{data.forEach((_,i)=>checks.add(i));dirty=true;draw();refresh()}
 find('treeNone').onclick=()=>{checks.clear();dirty=true;draw();refresh()}
 draw();refresh()
 return {digest:()=>dirty?hash(selected()):Promise.resolve(p.preview_sha256)}
}
