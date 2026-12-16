import {action,type Detail} from './protocol.js'
import {e,pairs,pre} from './view.js'

type Dialog=(title:string,html:string,button?:string,submit?:(v:Record<string,string>)=>Promise<void>)=>void

export async function decisionDialog(d:Detail,valid:()=>boolean,dialog:Dialog,refresh:()=>void){
  const stamp={job_id:d.job_id,expected_version:d.event,reply:d.reply}
  const p=await action('local_acceptance',{...stamp,op:'preview'})
  if(!valid()||p.version!==d.event||p.job_id!==d.job_id||p.reply!==d.reply||p.answered!==true||
      p.check!==d.recorded_check?.event||p.previous!==d.decision?.decision||
      typeof p.proof!=='string'||!/^[a-f0-9]{64}$/.test(p.proof)||!Array.isArray(p.unverified)||
      !Array.isArray(p.commands)||!Number.isSafeInteger(p.files)||p.applied!==false)
    throw Error('本轮验收依据已变化，请重新查看答复')
  const gate=(value:unknown)=>value===true?'通过':'未确认'
  const previous=p.previous==='accepted'?'本人已接受':p.previous==='changes_requested'?'本人要求修改':'未决定'
  dialog('本人验收 · 第 '+(d.reply||1)+' 次答复',
    pairs([['当前决定',previous],['文件变更',p.files],['比对来源',p.comparison==='inbox'?'材料包当前副本':'提交时的副本'],
      ['指定测试',gate(p.tests_passed)],['成果核验',gate(p.verified)]])+
    (p.check?'<details><summary>已记录的测试与范围</summary>'+pre(p.commands.join('\n'))+
      pre(Array.isArray(p.scope)?p.scope.join('\n')||'不允许文件变更':'未指定范围')+'</details>':'<p>本次答复尚无已记录的核验。可先在「测试」页核对并记录。</p>')+
    (p.unverified.length?'<p class="alert">'+e(p.unverified.join('。'))+'</p>':'')+
    '<details><summary>查看本轮答复</summary>'+pre(d.answer)+'</details>'+
    '<p>只记录你的决定，不改写测试结论、不合并文件、不通知助手。需要返工时可继续追问。</p>'+
    '<label>本轮决定<select name="decision" required><option value="">请选择</option><option value="accepted">接受本轮成果</option><option value="changes_requested">需要修改</option></select></label>',
    '记录决定',async ({decision})=>{
      if(!valid()||!['accepted','changes_requested'].includes(decision))throw Error('请重新核对本轮答复')
      const operation_id=crypto.randomUUID()
      const result=await action('local_acceptance',{...stamp,op:'decide',decision,operation_id,proof:p.proof})
        .catch(async err=>{
          const saved=await action('local_acceptance',{job_id:d.job_id,op:'receipt',operation_id})
          if(saved.state==='unknown')throw err
          return saved
        })
      if(result.job_id!==d.job_id||result.reply!==d.reply||result.operation_id!==operation_id||
         result.decision!==decision||result.proof!==p.proof||result.version!==d.event+1||result.applied!==false)
        throw Error('未收到匹配的验收回执，请刷新后核对')
      refresh()
    })
}
