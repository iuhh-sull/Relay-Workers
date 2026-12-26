import type {CopyReview,ReviewChoice} from '../../shared/copy-review.js'
import {locale} from './i18n.js'
const tr=(cn:string,en:string)=>locale()==='en'?en:cn
const element=<T extends keyof HTMLElementTagNameMap>(tag:T,text?:string)=>{
 const node=document.createElement(tag)
 if(text!==undefined)node.textContent=text
 return node
}

// Never place source text in an HTML string, an attribute or an error.
export async function confirmCopy(review:CopyReview,signal?:AbortSignal):Promise<ReviewChoice>{
 const dlg=element('dialog'),list=element('section'),actions=element('div')
 dlg.className='copyReview'
 dlg.setAttribute('aria-label',tr('导入前核对','Review before import'))
 const heading=element('h2',tr('请核对可能敏感的内容','Review potentially sensitive content'))
 const count=element('small')
 count.setAttribute('role','status')
 const remember=element('input'),rememberLabel=element('label')
 remember.type='checkbox'
 rememberLabel.append(remember,element('span',tr('允许本工作区的主端任务复用这些脱敏副本。内容或授权变化后重新核对。','Allow tasks in this workspace to reuse these masked copies. Review again when content or permissions change.')))
 const choices=new Set<number>(),protect=new Set<number>()
 // Only rendered rows with a masking option participate. Preserve explicit choices.
 const masks=new Map<number,HTMLInputElement>(),batch=element('button')
 batch.type='button'
 const pendingMasks=()=>[...masks].filter(([i])=>!choices.has(i)&&!protect.has(i))
 const minimum=review.minimum??0
 const exact=minimum>0&&minimum===review.items.length
 const update=()=>{
  const n=pendingMasks().length
  batch.hidden=batch.disabled=n<2
  batch.textContent=tr('脱敏带入本页可处理项（'+n+'）','Mask eligible files on this page ('+n+')')
  rememberLabel.hidden=!protect.size
  if(!protect.size)remember.checked=false
  apply.disabled=choices.size+protect.size<minimum
  count.textContent=tr('原样带入 ','Include unchanged ')+choices.size+' / '+review.items.length+tr(' 个文件',' files')+(protect.size?tr('，脱敏带入 ',' · Masked ')+protect.size:'')
 }
 batch.onclick=()=>{
  const pending=pendingMasks()
  for(const [index,mask] of pending){
   mask.checked=true
   protect.add(index)
  }
  update()
  pending[0]?.[1].focus()
 }
 const cancel=element('button',minimum?tr('返回调整选择','Back to selection'):tr('取消导入','Cancel import'))
 const apply=element('button',tr('按选择继续','Continue with selection'))
 apply.className='primary'
 const skip=element('button',tr('全部跳过','Skip all'))
 if(!minimum)actions.append(skip)
 actions.append(count,cancel,apply)
 const reasons:Record<string,string>={credentials:tr('疑似凭据','Possible credential'),identity:tr('身份信息','Personal information'),private_address:tr('本机或私有地址','Local or private address')}
 let rendered=0
 const more=element('button',tr('查看更多命中','Show more matches'))
 const render=()=>{
  more.remove()
  const end=Math.min(review.items.length,rendered+40)
  for(;rendered<end;rendered++){
   const index=rendered,item=review.items[index],group=element('article')
   const label=element('label'),box=element('input')
   box.type='checkbox'
   box.disabled=!!item.unavailable
   const mask=element('input')
    mask.type='checkbox'
    box.onchange=()=>{
     if(box.checked){choices.add(index);mask.checked=false;protect.delete(index)}
     else choices.delete(index)
     update()
    }
   label.append(box,element('span',tr('原样带入','Include unchanged')),element('code',item.file))
   group.append(label,element('small',reasons[item.reason]??tr('需要核对','Review required')))
   if(item.protectable&&!item.unavailable){
     masks.set(index,mask)
     const safe=element('label')
     mask.onchange=()=>{
      if(mask.checked){protect.add(index);box.checked=false;choices.delete(index)}
      else protect.delete(index)
      update()
     }
     safe.append(mask,element('span',tr('脱敏带入，写回时保留本机原值','Mask values and preserve originals on write-back')))
     group.append(safe)
    }
    if(item.unavailable)group.append(element('p',tr('二进制或超出完整预览范围。本次跳过。','Binary or exceeds the complete preview limit. Skipped.')))
   for(const row of item.lines){
    const line=element('pre'),pos=element('span',String(row.line)+'  ')
    line.tabIndex=0
    line.dir='ltr'
    line.setAttribute('data-user-content','')
    line.append(pos)
    let offset=0
    for(const [from,to] of row.spans){
     line.append(document.createTextNode(row.text.slice(offset,from)),element('mark',row.text.slice(from,to)))
     offset=to
    }
    line.append(document.createTextNode(row.text.slice(offset)))
    group.append(line)
   }
   list.append(group)
  }
  if(rendered<review.items.length)list.append(more)
 }
 more.onclick=()=>{
  const first=rendered
  render()
  update()
  const group=list.children[first] as HTMLElement
  const box=group.querySelector<HTMLInputElement>('input:enabled')
  if(box)box.focus()
  else{
   group.tabIndex=-1
   group.focus()
  }
 }
 skip.onclick=()=>{
  choices.clear();protect.clear()
  for(const box of list.querySelectorAll<HTMLInputElement>('input'))box.checked=false
  update()
 }
 render();update()
 const help=exact?tr('本次须保留完整清单。请逐项核对，或返回调整选择。','This selection must stay complete. Review each file or go back to change the selection.'):
  minimum?tr('请至少选一个文件，或返回调整选择。','Select at least one file or go back to change the selection.'):
   tr('未勾选的文件将跳过。','Unchecked files will be skipped.')
 dlg.append(heading,element('p',help+tr('选择「原样带入」后，副本内程序可以读取原文。',' Programs in the copy can read files included unchanged.')),batch,list,actions)
 if(review.rememberable)dlg.insertBefore(rememberLabel,actions)
 document.body.append(dlg)
 const stop=()=>dlg.close('cancel')
 try{
  if(signal?.aborted)throw signal.reason
  await new Promise<void>(resolve=>{
   dlg.onclose=()=>resolve()
   cancel.onclick=stop
   apply.onclick=()=>dlg.close('continue')
   signal?.addEventListener('abort',stop,{once:true})
   dlg.showModal()
  })
  if(dlg.returnValue!=='continue'||signal?.aborted)throw Error(tr('已取消导入','Import cancelled'))
  return {proof:review.proof,expires:review.expires,include:[...choices].sort((a,b)=>a-b),
   ...(review.rememberable&&remember.checked&&protect.size?{remember:true}:{}),
   ...(protect.size?{protect:[...protect].sort((a,b)=>a-b)}:{}),
    unavailable:review.items.flatMap((item,i)=>item.unavailable?[i]:[])}
 }finally{
  signal?.removeEventListener('abort',stop)
  masks.clear()
  list.replaceChildren()
  dlg.remove()
 }
}

// Preserve the original bytes and operation ID when adding the decision.
export async function reviewedUpload(upload:Blob,copy_choice:ReviewChoice){
 const length=new DataView(await upload.slice(0,4).arrayBuffer()).getUint32(0)
 const input=JSON.parse(await upload.slice(4,4+length).text())
 const header=new TextEncoder().encode(JSON.stringify({...input,copy_choice}))
 const size=new ArrayBuffer(4)
 new DataView(size).setUint32(0,header.length)
 return new Blob([size,header,upload.slice(4+length)],{type:upload.type})
}
