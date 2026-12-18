import {t} from './i18n.js'

type Report=(done:number,total:number,unit?:'bytes',detail?:string)=>void

// A form's fields can be replaced while an earlier read is pending. Keep the
// indicator tied to its original dialog and never update the next operation.
export async function fileProgress<T>(stage:string,work:(report:Report)=>Promise<T>,anchor?:HTMLElement):Promise<T>{
 if(typeof document==='undefined'||!document.body||!document.querySelector)return work(()=>{})
 const fields=document.querySelector<HTMLElement>('#modal[open] #fields')
 const owner=anchor??fields?.firstElementChild??document.body
 const node=document.createElement('div')
 node.className='fileProgress'
 const label=document.createElement('span'),value=document.createElement('small'),bar=document.createElement('progress')
 label.textContent=t(stage)
 label.setAttribute('role','status')
 bar.setAttribute('aria-label',label.textContent)
 node.append(label,value,bar)
 const start=performance.now()
 let count=''
 const refresh=()=>{
  if(!owner.isConnected||fields&&!fields.closest('dialog[open]'))return node.remove()
  const seconds=Math.floor((performance.now()-start)/1000)
  value.textContent=[count,seconds>0?seconds+' '+t('秒'):''].filter(Boolean).join(' · ')
 }
 // Avoid layout shifts on fast local reads. Keep the status visible even
 // when the selected file is far down a scrolling form.
 let clock:ReturnType<typeof setInterval>|undefined,observer:MutationObserver|undefined
 const show=setTimeout(()=>{
  if(!owner.isConnected)return
  if(fields){
   fields.after(node)
   observer=new MutationObserver(refresh)
   observer.observe(fields,{childList:true})
  }
  else document.body.append(node)
  refresh()
  clock=setInterval(refresh,1000)
 },140)
 try{
  return await work((done,total,unit,detail)=>{
   if(total>0){bar.max=total;bar.value=done}
   else bar.removeAttribute('value')
   count=detail??(unit==='bytes'?Math.floor(100*done/total)+'%':done.toLocaleString()+' / '+total.toLocaleString())
   if(node.isConnected)refresh()
  })
 }finally{
  clearTimeout(show)
  clearInterval(clock)
  observer?.disconnect()
  node.remove()
 }
}
