import {isRecord,validId,type Job} from './protocol.js'
import {blank,btn,e,label,pairs} from './view.js'

type Schedule={priority:number,group:string,depends_on:string[],deadline?:number,requirement?:'verified'|'accepted'}
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const prefix='depends_'
const failed=(job?:Job)=>!!job&&['cancelled','closed','failed'].includes(job.status)
const policy={answered:'收到完整答复',verified:'核验通过',accepted:'本人接受答复'}
const legend='前置任务只影响何时进入待确认状态，不会自动共享答复、文件或权限。'
const jobLabel=(job:Job)=>[job.assistant_id==='default'?'默认助手':job.assistant_id,
  job.project,job.paused&&!failed(job)&&job.status!=='completed'?(job.stuck?'已软暂停':'已暂停'):job.status==='failed'?'失败':label(job.status)].filter(Boolean).join(' · ')

// FormData is flattened by the workbench. Distinct field names preserve
// multiple choices and bind them to task IDs even if the list is reordered.
function dependencyChoices(jobs:Job[]){
 const pages:string[]=[]
 const list=jobs.filter(job=>uuid.test(job.id))
 for(let start=0;start<list.length;start+=20){
  const page=list.slice(start,start+20)
  const range=list.length>20?' · 第 '+(start+1)+' 至 '+(start+page.length)+' 项':' · '+list.length+' 项'
  pages.push(`<details><summary>从已加载任务中勾选${range}</summary>
   ${page.map(j=>`<label class="ack"><input type="checkbox" name="${prefix}${j.id}" value="${j.id}" ${failed(j)?'disabled':''}>
     <span>${e(j.title)}<br><small>${e(jobLabel(j))} · ${e(j.id)}${failed(j)?' · 无法作为前置任务':''}</small></span></label>`).join('')}
  </details>`)
 }
 return pages.join('')||'<p>未加载可选任务，可以粘贴已有任务的编号。</p>'
}

export function scheduleFields(jobs:Job[]):string {
 return `<details id="taskSchedule"><summary>调度与依赖</summary>
   <label class="ack"><input type="checkbox" name="scheduled" value="yes"><span>加入调度队列，满足条件后再由本人确认</span></label>
   <small>下列设置仅在勾选排队后生效。优先级数字越大越优先，等待时间也会影响顺序。</small>
   <div class="grid"><label>优先级（0 至 9）<input type="number" name="priority" value="0" min="0" max="9"></label>
     <label>调度组<input name="group" maxlength="64" value="default"></label></div>
   <label>排队截止时间（本机时区，可留空）<input type="datetime-local" name="deadline"></label>
   <h3>前置任务（可选）</h3><p>${legend}</p>
   ${dependencyChoices(jobs)}
   <label>粘贴任务编号，多个用逗号或换行分隔<textarea name="depends" rows="2" placeholder="可填写未加载的任务编号"></textarea></label>
   <small>勾选和粘贴的编号将合并去重，最多 100 项。</small>
   <label>全部前置任务都需要达到<select name="requirement">
     <option value="">${policy.answered}（默认）</option><option value="verified">${policy.verified}</option>
     <option value="accepted">${policy.accepted}</option></select></label>
 </details>`
}

export function readSchedule(fields:Record<string,string>,jobs:Job[]):Schedule|undefined{
 if(fields.scheduled!=='yes')return
 const group=fields.group?.trim()||'default',priority=fields.priority?.trim()||'0'
 if(!/^[0-9]$/.test(priority))throw Error('优先级须为 0 至 9 的整数')
 if(group.length>64)throw Error('调度组最多 64 个字符')
 const known=new Map(jobs.map(j=>[j.id,j]))
 const selected=new Set<string>()
 const include=(id:string)=>{
   if(!uuid.test(id))throw Error('请填写完整的前置任务编号，多个编号用逗号或换行分隔')
   if(failed(known.get(id)))throw Error('前置任务已取消、关闭或失败，请重新选择 · '+id)
   selected.add(id)
   if(selected.size>100)throw Error('每个任务最多选择 100 个不同的前置任务')
 }
 for(const [key,id] of Object.entries(fields)){
   if(!key.startsWith(prefix))continue
   if(key!==prefix+id||!known.has(id))throw Error('勾选的前置任务已变化，请重新核对')
   include(id)
 }
 for(const id of (fields.depends??'').toLowerCase().split(/[,，\s]+/).filter(Boolean))include(id)
 const plan:Schedule={priority:Number(priority),group,depends_on:[...selected]}
 if(fields.requirement){
   const kind=fields.requirement
   if(kind!=='verified'&&kind!=='accepted')throw Error('请重新选择前置任务条件')
   if(!selected.size)throw Error('请先勾选前置任务或粘贴任务编号')
   plan.requirement=kind
 }
 if(fields.deadline){
   const date=new Date(fields.deadline)
   const local=[date.getFullYear(),date.getMonth()+1,date.getDate(),date.getHours(),date.getMinutes()]
   const input=fields.deadline.split(/[-T:]/).map(Number)
   if(!Number.isFinite(date.getTime())||date.getTime()<=Date.now()||local.some((value,i)=>input[i]!==value))
     throw Error('请选择将来的有效排队截止时间')
   plan.deadline=date.getTime()
 }
 return plan
}

const reasons:Record<string,string>={
 dependency:'等待全部前置任务给出完整答复',dependency_verified:'等待全部前置任务核验通过',
 dependency_accepted:'等待本人接受全部前置任务的答复',dependency_failed:'前置任务已取消、关闭或失败，无法继续排队',
 incomplete:'调度信息不完整，请核对任务',deadline:'已超过排队截止时间',paused:'已暂停，请在任务中恢复',
 assistant_scope:'超出助手权限上限，请核对本次范围',project_instructions:'项目说明已失效，请核对授权或移除说明副本',
 site_paused:'本站已暂停，恢复后继续核对',site_model:'本站暂不允许此模型',site_changed:'站点绑定已变化，请核对原配置',
 provider_unavailable:'站点不可用，请检查站点配置',cooldown:'站点正在冷却',provider_limit:'站点剩余额度已用完',
 window_requests:'滚动窗口内的请求次数已达上限',window_tokens:'滚动窗口内的 Token 已达上限',window_estimate:'预计用量超过单个窗口限额',
 environment:'执行环境尚未就绪',invalid_budget:'调度预算配置无效',global_slots:'全局并发名额已满',
 provider_slots:'本站并发名额已满',shared_slots:'共享并发名额已满',group_slots:'本调度组并发名额已满',
 input_bytes:'可用输入容量不足',tokens:'任务未指定 Token 预算或剩余预算不足',
 cpu:'可用 CPU 不足',memory:'可用内存不足',disk:'可用磁盘空间不足',
 cpu_unknown:'暂时无法读取 CPU 用量',memory_unknown:'暂时无法读取内存用量',disk_unknown:'暂时无法读取磁盘余量'
}
const localTime=(at:unknown)=>typeof at==='number'&&at>0&&Number.isFinite(new Date(at).getTime())?
 new Date(at).toLocaleString('zh-CN',{hour12:false}):undefined
function duration(ms:unknown){
 if(typeof ms!=='number'||ms<0||!Number.isFinite(ms))return '等待时间未知'
 const s=Math.floor(ms/1000)
 return '已等待 '+(s>=3600?Math.floor(s/3600)+' 小时 '+Math.floor(s/60)%60+' 分':
   s>=60?Math.floor(s/60)+' 分 '+s%60+' 秒':s+' 秒')
}

export function scheduleReport(rows:unknown[],jobs:Job[]):string{
 if(!Array.isArray(rows))throw Error('未收到有效的调度队列，请刷新')
 if(!rows.length)return blank('当前没有排队任务')
 const known=new Map(jobs.map(j=>[j.id,j]))
 const link=(id:unknown,text:string)=>{
   if(typeof id!=='string'||!validId(id))return '<small>任务编号无效，请刷新</small>'
   const job=known.get(id)
   return `<div class="wrap peerLinks">${btn('job',text,id)}<strong>${e(job?.title||id)}</strong></div>
     ${job?`<small>${e(jobLabel(job))} · ${e(id)}</small>`:''}`
 }
 return `<p>共 ${rows.length} 项排队任务。满足条件后仍需本人确认。${legend}</p>`+rows.map(row=>{
  if(!isRecord(row))return blank('任务记录不完整，请刷新')
  const plan=isRecord(row.schedule)?row.schedule:undefined
  const deps=Array.isArray(plan?.depends_on)?plan.depends_on:[]
  const wait=new Set<string>(Array.isArray(row.wait_reasons)?row.wait_reasons.filter(r=>typeof r==='string'):[])
  if(row.paused===true)wait.add('paused')
  if(!plan)wait.add('incomplete')
  const gate=plan?.requirement??'answered'
  const condition=typeof gate==='string'&&Object.hasOwn(policy,gate)?policy[gate as keyof typeof policy]:'未知条件，请核对'
  const deadline=localTime(plan?.deadline),next=localTime(row.next_window_at)
  return `<section class="entry">${link(row.job_id,'打开任务')}
   <p>${e(label(String(row.provider??'')))} · ${duration(row.queue_wait_ms)}</p>
   ${wait.size?`<ul>${[...wait].map(reason=>`<li>${e(Object.hasOwn(reasons,reason)?reasons[reason]:'其他等待原因 · '+reason)}</li>`).join('')}</ul>`:
     '<p>等待下一轮调度，暂未报告阻塞原因。</p>'}
   ${plan?pairs([['调度组',plan.group],['优先级',plan.priority]]):''}
   ${deadline?`<p>排队截止 · ${e(deadline)}</p>`:''}
   ${next?`<p>预计滚动窗口释放 · ${e(next)}</p>`:''}
   ${deps.length?`<details open><summary>${deps.length} 个前置任务均需${e(condition)}</summary>
      <div class="dagFlow">
        <div class="dagCol">${deps.map(depId=>{
          if(typeof depId!=='string'||!validId(depId))return '<small>任务编号无效</small>'
          const job=known.get(depId)
          const tone=failed(job)?'bad':job&&gate==='answered'&&['answered','completed','sleeping'].includes(job.status)?'live':'warn'
          return `<button type="button" class="dagNode dag-${tone}" data-do="job" data-arg="${e(depId)}">
            <strong data-user-content>${e(job?.title?.slice(0,32)||depId.slice(0,8))}</strong>
            <small>${e(job?jobLabel(job):depId.slice(0,8))}</small></button>`
        }).join('')}</div>
        <div class="dagEdge" aria-hidden="true"><span class="dagArrow">→</span><small>${e(condition)}</small><span class="dagArrow">→</span></div>
        <div class="dagTarget"><strong data-user-content>${e(known.get(String(row.job_id))?.title?.slice(0,32)||String(row.job_id).slice(0,8))}</strong><small>${e(label('queued'))}</small></div>
      </div></details>`:''}
  </section>`
 }).join('')
}
