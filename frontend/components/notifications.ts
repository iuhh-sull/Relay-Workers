import {action,isRecord,type Detail} from './protocol.js'
import {btn,e,label,blank} from './view.js'

type Dialog=(title:string,fields:string)=>void
const titles:Record<string,string>={
 'task.created':'任务已创建','task.updated':'任务状态有变化','task.progress':'任务有进展','task.sleeping':'任务休眠',
 'task.rebuilding':'正从检查点重建','tool.started':'工具开始执行','tool.finished':'工具执行结束','tool.failed':'工具执行出错',
 'tool.uncertain':'工具结果待核对','answer.ready':'收到完整答复','approval.required':'等待本人确认','approval.denied':'本次操作未获批准',
 'recovery.wait':'等待恢复','recovery.503':'收到 HTTP 503','recovery.retry':'同站重试','recovery.restored':'请求恢复响应',
 'recovery.interrupted':'任务中断','compact.started':'开始压缩','compact.completed':'压缩完成','compact.failed':'压缩失败',
 'compact.uncertain':'压缩结果待核对','session.handoff':'会话交接','control.acquired':'本人接管终端','control.released':'归还终端',
 'files.changed':'副本发生变更','tests.recorded':'已保存核验记录','tests.passed':'测试核验通过','tests.failed':'指定测试失败',
 'usage.updated':'用量已更新','usage.warning':'用量提醒','resource.released':'任务运行资源已释放',
 'message.queued':'消息已入队','message.removed':'已移除消息','message.edited':'已编辑消息','message.reordered':'消息已重新排序',
 'message.ready':'副本已保存，准备发送','message.deferred':'自动切换已停止，消息保留在队列中',
 'message.cleared':'已清空消息','message.claimed':'正在投递','message.accepted':'消息送达','message.rejected':'消息未送达',
 'message.uncertain':'投递待核对','transfer.approved':'接力已确认','transfer.rejected':'接力已拒绝','control.requested':'已提交控制请求',
 'artifact.next_stage':'已创建下一阶段任务','artifact.review_requested':'已创建独立审查任务',
 'schedule.requeued':'等待前置任务重新满足条件','artifact.decision':'本人验收决定已记录'
}
const describe=(s:string)=>Object.hasOwn(titles,s)?titles[s]:s
const integer=(v:unknown):v is number=>Number.isSafeInteger(v)&&Number(v)>=0
const size=40
// Anchor older pages at their original last event, so concurrent updates never
// shift rows underneath the user. Each interaction reads only one batch.
export async function notificationDialog(d:Detail,arg:string,current:()=>boolean,dialog:Dialog){
 if(!integer(d.event))throw Error('没有可用的事件编号')
 const latest=!arg||arg==='latest'
 const end=latest?d.event:Number(arg)
 if(!integer(end)||end>d.event)throw Error('请重新打开任务事件')
 const after=Math.max(0,end-size)
 const r=await action('local_notifications',{job_id:d.job_id,after_event:after})
 if(!current())return
 if(r.job_id!==d.job_id||!Array.isArray(r.events)||r.events.length>80||r.events.length<end-after||
    r.last_event!==after+r.events.length)throw Error('事件回执不完整或任务已变化，请重新读取')
 const rows=r.events.slice(0,end-after).map((v,i)=>{
  if(!isRecord(v)||v.job_id!==d.job_id||v.event!==after+i+1||typeof v.at!=='string'||!Number.isFinite(Date.parse(v.at))||
     typeof v.kind!=='string'||typeof v.phase!=='string'||!Array.isArray(v.notifications))
    throw Error('事件序号或状态不匹配，请重新读取')
  const notes=v.notifications.map(n=>{
   if(!isRecord(n)||typeof n.kind!=='string'||n.count!==undefined&&(!integer(n.count)||!n.count))
     throw Error('事件分类不完整，请重新读取')
   return e(describe(n.kind))+(n.count?' × '+n.count:'')
  })
  const at=new Date(v.at).toLocaleString('zh-CN',{hour12:false})
  return '<section class="entry"><small>第 '+v.event+' 条 · '+e(at)+' · '+e(label(v.phase))+'</small><p>'+
    (notes.length?notes.join(' · '):e(describe(v.kind)))+'</p></section>'
 })
 const nav='<div class="wrap">'+btn('taskEvents','更早事件',String(after),'',after?'':'已到最早')+
  btn('taskEvents','较新事件',String(Math.min(d.event,end+size)),'',end<d.event?'':'已到最新')+
  btn('taskEvents','最新事件','latest')+'</div>'
 dialog('任务事件 · '+(rows.length?(after+1)+' 至 '+end:'暂无记录'),nav+
   '<p>按编号由新到旧排列。本页只显示状态和数量，执行证据可在测试或执行明细页核对。</p>'+
   (rows.length?rows.reverse().join(''):blank('没有事件'))+(rows.length>5?nav:''))
}
