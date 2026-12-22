import {action,ended,type Bucket,type Job,type Page,JobPages,validId} from './protocol.js'
import {e,icon,label,pairs} from './view.js'
import {t,localize} from './i18n.js'

const collection=()=>({rows:[] as Job[],pages:new JobPages()})
export class HistoryLists {
  main=collection()
  archive=collection()
  trash=collection()
  cursor?:number
  merge(bucket:Bucket,page:Page,append:boolean,keep:Set<string>,size:number){
    if(page.bucket&&page.bucket!==bucket)throw Error('返回的会话列表不匹配')
    if(page.reset_history){
      this.main=collection();this.archive=collection();this.trash=collection()
    }
    const group=this[bucket],priorOffset=group.pages.offset
    for(const move of page.moves??[]){
      for(const list of [this.main,this.archive,this.trash])list.pages.forget(list.rows,move.id)
      // A restored record may belong further back than the loaded prefix.
      if(move.bucket!=='purged')this[move.bucket].pages.more=true
    }
    this.cursor=page.history_version
    // A move concurrent with "load more" can shift the requested offset.
    // Re-read the head before continuing from the corrected offset.
    if(append&&(page.reset_history||priorOffset!==group.pages.offset||page.moves?.length))return false
    group.rows=group.pages.merge(group.rows,page,append,keep,size)
    return true
  }
}

type MenuOp='archive'|'unarchive'|'restore'|'delete'|'purge'
type Operation=MenuOp|'cleanup'
const labels={archive:'归档',unarchive:'取消归档',restore:'恢复记录',delete:'删除记录',purge:'永久删除',cleanup:'重试清理'}
const symbols={archive:'archive',unarchive:'restore',restore:'restore',delete:'trash',purge:'trash'}
const destinations={archive:'archive',unarchive:'main',restore:'main',delete:'trash',purge:'purged',cleanup:'purged'}
const notices={archive:'已归档，可在「已归档」中取消归档',unarchive:'已取消归档',restore:'已恢复到「未归档」',delete:'已移至回收站，可在回收站恢复',purge:'已永久删除本机会话及工作副本',cleanup:'已清理本地副本'}

export function recordMenu(menu:HTMLElement,select:(job:Job,op:MenuOp)=>void){
  let anchor:HTMLElement|undefined
  const items=()=>[...menu.querySelectorAll<HTMLButtonElement>('button')]
  function close(focus=false){
    if(!anchor)return
    const target=anchor
    menu.hidePopover()
    if(focus)target.focus({preventScroll:true})
  }
  menu.addEventListener('beforetoggle',ev=>{
    if((ev as ToggleEvent).newState==='closed'){
      anchor?.setAttribute('aria-expanded','false')
      anchor=undefined
    }
  })
  menu.addEventListener('keydown',ev=>{
    if(ev.key==='Tab'){close(true);return}
    if(!['ArrowDown','ArrowUp','Home','End','Escape'].includes(ev.key))return
    ev.preventDefault();ev.stopPropagation()
    if(ev.key==='Escape')return close(true)
    const buttons=items(),index=buttons.indexOf(document.activeElement as HTMLButtonElement)
    buttons[ev.key==='Home'?0:ev.key==='End'?buttons.length-1:
      (index+(ev.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length]?.focus()
  })
  // A native auto popover can be dismissed by the same secondary pointer
  // release that opened it. Dismiss on the next outside press instead.
  document.addEventListener('pointerdown',ev=>{
    if(anchor&&!menu.contains(ev.target as Node))close()
  },true)
  document.addEventListener('wheel',ev=>{if(anchor&&!menu.contains(ev.target as Node))close()},{passive:true})
  window.addEventListener?.('resize',()=>close())
  return (source:Job,target:HTMLElement,point?:MouseEvent)=>{
    close()
    const job={...source}
    const ops:MenuOp[]=job.bucket==='trash'?['restore','purge']:[job.bucket==='archive'?'unarchive':'archive','delete']
    menu.innerHTML=localize('<small data-user-content>'+e(job.title||job.id)+'</small>'+ops.map(op=>
      `<button type="button" role="menuitem" class="${op==='delete'||op==='purge'?'danger':''}" data-history="${op}">${icon(symbols[op])}${t(labels[op])}</button>`).join(''))
    items().forEach((button,index)=>button.onclick=()=>{close(true);select(job,ops[index])})
    anchor=target
    if(target.classList.contains('jobMore'))target.setAttribute('aria-expanded','true')
    menu.showPopover()
    const rect=target.getBoundingClientRect()
    const mouse=point&&(point.clientX||point.clientY)
    const x=mouse?point.clientX:rect.right-menu.offsetWidth
    const y=mouse?point.clientY:rect.bottom
    menu.style.left=Math.max(8,Math.min(x,innerWidth-menu.offsetWidth-8))+'px'
    menu.style.top=Math.max(8,Math.min(y,innerHeight-menu.offsetHeight-8))+'px'
    items()[0]?.focus({preventScroll:true})
  }
}

type Dialog=(title:string,html:string,caption?:string,submit?:()=>Promise<void>)=>void
type Target=Pick<Job,'id'|'record_version'|'event'>
export async function changeRecord(job:Target,op:Operation,refresh:()=>Promise<void>){
  if(!validId(job.id)||!Number.isSafeInteger(job.record_version))throw Error('请刷新会话列表后重试')
  const confirmed=op==='delete'||op==='purge'||op==='cleanup'
  try{
    const reply=await action('local_history',{op,job_id:job.id,record_version:job.record_version,
      ...(confirmed?{confirmed:true}:{}),...(op==='delete'||op==='purge'?{expected_version:job.event}:{})})
    if(reply.ok!==true||reply.job_id!==job.id||reply.bucket!==destinations[op]||!Number.isSafeInteger(reply.record_version))
      throw Error('未收到匹配的会话操作回执')
    return reply.cleanup?'会话已删除，本地副本清理未完成。请在回收站重试清理。':notices[op]
  }finally{await refresh()}
}

export function recordAction(job:Job,op:MenuOp,dialog:Dialog,apply:(op:Operation)=>Promise<void>,open:(id:string)=>void){
  if(op!=='delete'&&op!=='purge')return apply(op)
  const info=pairs([['会话',job.title],['状态',label(job.status)],['任务编号',job.id]])
  if(!ended(job.status)){
    dialog('会话尚未结束',info+'<p>请先打开会话，在「当前状态」中保存并结束或取消任务，再删除记录。只想从列表收起时，可直接归档，助手会继续工作。</p>',
      '打开会话',async()=>open(job.id))
    return
  }
  const purge=op==='purge'
  const copy=purge?'将永久删除本机对话、事件、检查点、队列、该任务的记忆（含固定项）、工作副本、写回恢复点及未下载的成果。无法撤销。原项目、已下载文件、助手和项目记忆不受影响。':
    '移到回收站后可恢复，工作副本和成果暂时保留。'
  dialog(purge?'永久删除会话？':'删除这条会话记录？',info+`<p class="${purge?'alert':''}">${copy}</p>`,
    purge?'永久删除':'移到回收站',()=>apply(op))
  document.getElementById('submit')?.classList.add('destructive')
}
