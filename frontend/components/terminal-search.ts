import type {ConsoleView} from './terminal.js'
import {t} from './i18n.js'

// Search only the active terminal buffer or the displayed historical screen.
// Neither the query nor navigation is sent through the PTY or stored.
export function terminalSearch(terminal:ConsoleView){
 const byId=(id:string)=>document.getElementById(id)!
 const toggle=byId('termFind'),bar=byId('termSearch'),status=byId('termMatch')
 const input=byId('termQuery') as HTMLInputElement,screen=byId('snapshot')
 let saved:string|undefined
 let cursor=-1
 function clear(){
  if(saved!==undefined)screen.textContent=saved
  terminal.clearSearch()
  status.textContent=''
  cursor=-1
 }
 function close(){
  if(bar.hidden)return
  bar.hidden=true
  toggle.setAttribute('aria-expanded','false')
  input.value=''
  clear()
 }
 function exit(){
  close()
  if(saved!==undefined)screen.focus()
  else terminal.focus()
 }
 function open(){
  bar.hidden=false
  toggle.setAttribute('aria-expanded','true')
  input.focus()
  input.select()
 }
 function find(previous=false,changed=false){
  const text=input.value
  if(!text)return clear()
  if(saved===undefined){
   status.textContent=t(terminal.find(text,previous,changed)?'已定位':'未找到')
   return
  }
  // Use literal matching and text nodes even for untrusted terminal output.
  const matches=Array.from(saved.matchAll(new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'giu')),m=>m.index)
  if(!matches.length){clear();status.textContent=t('未找到');return}
  cursor=changed?0:(cursor+(previous?-1:1)+matches.length)%matches.length
  const index=matches[cursor],mark=document.createElement('mark')
  mark.textContent=saved.slice(index,index+text.length)
  screen.replaceChildren(saved.slice(0,index),mark,saved.slice(index+text.length))
  mark.scrollIntoView({block:'nearest',inline:'nearest'})
  status.textContent=(cursor+1)+' / '+matches.length
 }
 toggle.onclick=()=>bar.hidden?open():exit()
 byId('termPrev').onclick=()=>find(true)
 byId('termNext').onclick=()=>find()
 byId('termClear').onclick=exit
 input.oninput=ev=>{if(!(ev as InputEvent).isComposing)find(false,true)}
 input.addEventListener('compositionend',()=>find(false,true))
 document.addEventListener('keydown',ev=>{
  if(ev.isComposing||ev.keyCode===229||!toggle.getClientRects().length||document.querySelector('dialog[open]'))return
  const shortcut=(ev.ctrlKey||ev.metaKey)&&ev.shiftKey&&!ev.altKey&&ev.key.toLowerCase()==='f'
  if(!shortcut&&(bar.hidden||!bar.contains(ev.target as Node)||ev.key!=='Escape'&&(ev.key!=='Enter'||ev.target!==input)))return
  ev.preventDefault()
  ev.stopPropagation()
  if(shortcut)open()
  else if(ev.key==='Escape')exit()
  else find(ev.shiftKey)
 },true)
 function reset(){close();saved=undefined;screen.textContent=''}
 return {close,reset,live(){if(saved!==undefined)reset()},snapshot(value:string){
  if(saved===value)return
  close()
  saved=value
  screen.textContent=value
 }}
}
