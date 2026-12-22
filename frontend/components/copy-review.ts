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
 const choices=new Set<number>()
 const minimum=review.minimum??0
 const exact=minimum>0&&minimum===review.items.length
 const update=()=>{
  apply.disabled=choices.size<minimum
  count.textContent=tr('原样带入 ','Include unchanged ')+choices.size+' / '+review.items.length+tr(' 个文件',' files')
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
   box.onchange=()=>{if(box.checked)choices.add(index);else choices.delete(index);update()}
   label.append(box,element('span',tr('原样带入','Include unchanged')),element('code',item.file))
   group.append(label,element('small',reasons[item.reason]??tr('需要核对','Review required')))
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
  const group=list.children[first] as HTMLElement
  const box=group.querySelector<HTMLInputElement>('input:enabled')
  if(box)box.focus()
  else{
   group.tabIndex=-1
   group.focus()
  }
 }
 skip.onclick=()=>{
  choices.clear()
  for(const box of list.querySelectorAll<HTMLInputElement>('input'))box.checked=false
  update()
 }
 render();update()
 const help=exact?tr('本次须保留完整清单。请逐项核对，或返回调整选择。','This selection must stay complete. Review each file or go back to change the selection.'):
  minimum?tr('请至少选一个文件，或返回调整选择。','Select at least one file or go back to change the selection.'):
   tr('未勾选的文件将跳过。','Unchecked files will be skipped.')
 dlg.append(heading,element('p',help+tr('勾选后，副本内程序可以读取原文。',' Programs in the copy can read included text.')),list,actions)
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
   unavailable:review.items.flatMap((item,i)=>item.unavailable?[i]:[])}
 }finally{
  signal?.removeEventListener('abort',stop)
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
