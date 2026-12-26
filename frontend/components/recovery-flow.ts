import {action,post,queue,type Data,type Detail} from './protocol.js'
import {locale,t} from './i18n.js'
import {escapeHTML as e} from './readable.js'
import {fileProgress} from './file-progress.js'

type Host={
 dialog:(title:string,html:string,caption?:string,submit?:()=>Promise<void>)=>void
 current:()=>Detail|undefined
 guard:(d:Detail)=>void
 refresh:()=>void
 warn:(text:string)=>void
}
const txt=(zh:string,en:string)=>locale()==='en'?en:zh
const modes=['manual','safe','autonomous'] as const
const toggles=['reconnect','same_site','reconcile','save_copy','resume'] as const
type Mode=typeof modes[number]
type Toggle=typeof toggles[number]
type Settings={version:number,mode:Mode}&Record<Toggle,boolean>

const modeLabel=(mode:Mode)=>({
 manual:txt('完全手动','Manual'),
 safe:txt('安全自动恢复','Safe automatic recovery'),
 autonomous:txt('高自主恢复','Extended automatic recovery')
})[mode]
const modeHelp=(mode:Mode)=>({
 manual:txt('断线后，由你决定何时继续。','You decide when to resume after a disconnect.'),
 safe:txt('核对通过后，在原站最多自动重建 2 次。','Try up to 2 restarts on the original site after checks pass.'),
 autonomous:txt('默认。核对通过后，在原站最多自动重建 5 次。','Default. Try up to 5 restarts on the original site after checks pass.')
})[mode]
const settingLabel=(key:Toggle)=>({
 reconnect:txt('重连断开的终端','Reconnect the terminal'),
 same_site:txt('在原站恢复会话','Restore the session on the original site'),
 reconcile:txt('用本地回执核对消息投递','Check message delivery against local receipts'),
 save_copy:txt('运行期间保存工作副本检查点','Save working copy checkpoints while running'),
 resume:txt('接续未完成的任务','Resume unfinished tasks')
})[key]

const button=(op:string,label:string,arg='',primary=false)=>
 '<button type="button" data-do="'+e(op)+'" data-arg="'+e(arg)+'"'+(primary?' class="primary"':'')+'>'+e(label)+'</button>'
const fact=(key:string,value:string|number)=>'<div><dt>'+e(key)+'</dt><dd>'+e(value)+'</dd></div>'
function reason(text:string){
 if(locale()!=='en')return text
 const hint=t(text)
 if(!/[\u3400-\u9fff]/.test(hint))return hint
 if(/预算|轮数|时限/.test(text))return 'This task has reached its time, turn or token limit.'
 if(/冷却/.test(text))return 'Waiting for the original site to accept requests.'
 if(/站点|绑定/.test(text))return 'Check the original site and model settings.'
 if(/操作|执行|命令/.test(text))return 'Check the last operation before resuming.'
 if(/终端|接管/.test(text))return 'Review the terminal session before resuming.'
 if(/副本|检查点/.test(text))return 'Review the saved files before resuming.'
 return 'Open details to review what interrupted this task.'
}

// This card replaces the offline interruption banner. Live PTYs still
// have their own retry, permission and command-review actions.
function canResume(d:Detail){
 const r=d.recovery
 return r&&!r.next_at&&!d.scope_conflict&&!d.live&&d.status==='interrupted'&&
  (r.can_owner_resume??(r.can_recover&&!r.pending&&!r.uncertain&&!r.messages))
}
export function recoveryCard(d:Detail){
 const r=d.recovery
 if(!r||d.status!=='interrupted'||d.live||d.awaiting_input||d.legacy||d.demo||
    d.bucket&&d.bucket!=='main'||d.handoff||d.limit||d.command_review?.pending)return ''
 const head=queue(d)[0]
 const delivery=head?.delivery_state==='uncertain'&&head.delivery_id
 const scheduled=!!r.next_at
 const issue=d.scope_conflict||r.previous_error||r.blocked
 const needReview=r.uncertain||r.pending>0
 const title=scheduled?txt('正在恢复任务','Resuming task'):txt('任务意外中断','Task interrupted')
 const time=scheduled&&r.next_at!>Date.now()+1000?new Date(r.next_at!).toLocaleTimeString(locale()==='en'?'en':'zh-CN'):''
 const note=scheduled?time?txt('预计重试时间 ','Next attempt at ')+time:txt('正在核对副本和回执。','Checking the copy and receipts.'):
  canResume(d)&&(needReview||r.messages)?txt('从保存的副本继续，保留待核对消息。旧命令可能已执行，不会自动重放。','Resume from saved files and keep unconfirmed messages. Previous commands may have run and will not be replayed.'):
  delivery?txt('尚未确认最后一条消息是否送达。请核对后再继续。','Check whether the last message arrived before continuing.'):
  needReview?txt('有操作可能已执行，请先核对回执。','An operation may have run. Check the receipts first.'):
  issue?reason(issue):''
 let primary=''
 if(!scheduled){
  if(canResume(d))primary=button('recoveryFlow',txt('继续任务','Resume task'),'start',true)
  else if(delivery)primary=button('resolveDelivery',txt('核对队首消息','Review message'),head.id,true)
  else if(r.messages)primary=button('showQueue',txt('查看消息队列','View queue'),'',true)
  else if(d.scope_conflict)primary=button('tab',txt('查看权限','Check permissions'),'permissions',true)
  else if(d.rebuild&&!d.rebuild.blocked)primary=button('rebuild',txt('核对后继续','Review and resume'),'',true)
 }
 // A matching local binding is evidence of a configured route, not a live
 // availability probe. Keep the provider and model visible without a ping.
 const site=d.site==='已移除'?txt('已移除','Removed'):d.provider
 return '<section class="recoveryCard" aria-label="'+title+'">'+
  '<div class="recoveryHeading"><strong role="status">'+title+'</strong><small data-user-content>'+e(site)+' · '+e(d.model)+'</small>'+
   button('recoveryFlow',txt('恢复设置','Recovery settings'),'settings')+'</div>'+
  '<dl>'+fact(txt('工作副本','Working copy'),r.saved?txt('已保存','Saved'):txt('待核对','Check files'))+
   fact(txt('未完成操作','Pending operations'),r.pending||r.uncertain&&txt('待核对','Review')||0)+
   fact(txt('待核对消息','Messages to review'),r.messages)+
   fact(txt('原站设置','Original site'),d.scope_conflict||d.site==='已移除'?txt('待核对','Review'):txt('已保留','Retained'))+'</dl>'+
  (note?'<p>'+e(note)+'</p>':'')+
  '<div class="wrap">'+primary+button('tab',txt('查看详情','View details'),'recovery')+
   (d.recovery_files?button('recoverFiles',txt('取回中断副本','Get saved files')):'')+'</div></section>'
}

function settings(data:Data):Settings{
 const s=data as Settings
 if(!Number.isSafeInteger(s.version)||s.version<0||!modes.includes(s.mode)||toggles.some(key=>typeof s[key]!=='boolean'))
  throw Error(txt('恢复设置已变化，请重新打开。','Reopen recovery settings to load the latest values.'))
 return s
}
async function openSettings(host:Host){
 const saved=settings(await action('local_recovery_policy',{op:'get'}))
 const title=txt('异常恢复策略','Recovery settings')
 const options=modes.map(mode=>'<label><input type="radio" name="recovery_mode" value="'+mode+'"'+
  (saved.mode===mode?' checked':'')+'><span><strong>'+modeLabel(mode)+'</strong><small>'+modeHelp(mode)+'</small></span></label>').join('')
 const checks=toggles.map(key=>'<label><input type="checkbox" name="'+key+'"'+(saved[key]?' checked':'')+'>'+settingLabel(key)+'</label>').join('')
 host.dialog(title,'<section id="recoverySettings"><fieldset aria-label="'+title+'">'+options+'</fieldset>'+
  '<details><summary>'+txt('自定义恢复步骤','Customize recovery steps')+'</summary>'+checks+
  '<small>'+txt('自动接续需要同时开启终端重连、原站恢复和接续未完成任务。','Automatic resumption requires terminal reconnection, original-site recovery and unfinished task resumption.')+'</small></details>'+
  '<p>'+txt('适用于本机任务。恢复沿用原权限、模型和提醒值，新的请求可能产生费用。消息或命令结果无法确认时会暂停。','Applies to tasks on this device. Recovery keeps the original permissions, model and reminders. New requests may incur charges. Unverified deliveries and commands pause recovery.')+
  '</p><div class="wrap">'+button('settings',txt('返回设置','Back to settings'))+'</div></section>',txt('保存设置','Save settings'),async()=>{
   const mode=root.querySelector<HTMLInputElement>('input[name=recovery_mode]:checked')!.value as Mode
   const prefs=Object.fromEntries(toggles.map(k=>[k,input(k).checked]))
   const result=settings(await action('local_recovery_policy',{op:'save',expected_version:saved.version,mode,...prefs}))
   if(result.version!==saved.version+1||result.mode!==mode||toggles.some(k=>result[k]!==prefs[k]))
    throw Error(txt('保存结果有变化，请重新查看恢复设置。','Reopen recovery settings to check the saved values.'))
   host.refresh()
  })
 const root=document.querySelector<HTMLElement>('#recoverySettings')!
 const input=(k:Toggle)=>root.querySelector<HTMLInputElement>('input[name='+k+']')!
 const applyMode=(mode:Mode,changed=false)=>{
  for(const k of toggles){
   const field=input(k)
   if(changed&&k!=='save_copy')field.checked=mode!=='manual'
   field.disabled=k!=='save_copy'&&mode==='manual'
  }
 }
 applyMode(saved.mode)
 for(const option of root.querySelectorAll<HTMLInputElement>('input[name=recovery_mode]'))
  option.onchange=()=>applyMode(option.value as Mode,true)
}

export function recoveryFlow(host:Host){
 const busy=new Set<string>()
 return async(arg:string):Promise<void>=>{
  if(arg==='settings')return openSettings(host)
  const d=host.current()
  if(arg!=='start'||!d||!canResume(d))
   throw Error(txt('任务状态已变化，请刷新后核对。','Task status changed. Refresh before resuming.'))
  host.guard(d)
  const id=d.job_id
  if(busy.has(id))return
  busy.add(id)
  try{
   const receipt=await fileProgress(txt('正在核对副本和回执','Checking the copy and receipts'),()=>post('recover',{id}))
   if(receipt.ok!==true||receipt.id!==id||!Number.isSafeInteger(receipt.version)||Number(receipt.version)<=d.event)
    throw Error(txt('请刷新查看恢复结果。','Refresh to check recovery status.'))
   if(host.current()?.job_id===id)host.warn(txt('已开始在原站恢复任务。','Resuming on the original site.'))
  }finally{
   busy.delete(id)
   if(host.current()?.job_id===id)host.refresh()
  }
 }
}
