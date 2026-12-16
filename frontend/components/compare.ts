import {action,post,validId,validateDetail,type Detail,type Job} from './protocol.js'
import {btn,date,diffView,e,label,pairs,pre} from './view.js'

type Dialog=(title:string,html:string,button?:string,submit?:(v:Record<string,string>)=>Promise<void>)=>void
const stamp=(d:Detail)=>({job_id:d.job_id,reply:d.reply,expected_version:d.event})
type Side={job_id:string;reply:number;version:number;assistant_id:string;provider:string;model:string;effort:string;
  verified?:boolean;tests_passed?:boolean;decision?:string;answer:string;tokens:number|null;attempts:number|null;unverified:string[]}
type Item={file:string|null;sha256:string|null;baseline:string|null;status:string}
const meanings={same:'结果一致',conflict:'同一基线，双方修改不同',left_only:'仅 A 修改',right_only:'仅 B 修改',
  different_base:'起始副本不同',unknown:'副本不完整，无法判定',path:'文件名大小写或规范化冲突'}
type Row={file:string;left:Item;right:Item;state:keyof typeof meanings}

const decision=(s:Side)=>s.decision==='accepted'?'本人已接受':s.decision?'本人要求修改':'未决定'
const gate=(value?:boolean)=>value===undefined?'未记录':value?'通过':'有待核对项'
function overview(name:string,s:Side,demo=false){
  return `<section><h3>${e(name)} · ${e(s.assistant_id==='default'?'默认助手':s.assistant_id)} · 第 ${e(s.reply||1)} 次答复</h3>
    <p>${demo?'本机演练 · 未调用模型':e(label(s.provider))+' · '+e(s.model)+' · '+e(label(s.effort))}</p>
    ${pairs([['累计 Token',s.tokens??'未知'],['请求尝试',s.attempts??'未知'],['上次核验',gate(s.verified)],['指定测试',gate(s.tests_passed)],['本人决定',decision(s)]])}
    ${s.unverified.length?`<p class="alert">${e(s.unverified.join('。'))}</p>`:''}
    <details open><summary>${e(name)} 的答复</summary>${pre(s.answer)}</details></section>`
}
function fileCard(row:Row,i:number){
  const state=(v:Item)=>v.status==='unchanged'?'未修改':v.status==='absent'?'不在副本中':label(v.status)
  const show=(v:Item)=>pairs([['文件',v.file??'—'],['起始 SHA-256',v.baseline??'无'],['成果 SHA-256',v.sha256??'无']])
  const identical=row.state==='different_base'&&row.left.sha256===row.right.sha256
  const blocked=['path','unknown','same'].includes(row.state)||identical
  return `<section class="compareFile"><strong>${e(row.file)}</strong>
    <p>${e(meanings[row.state])}${identical?'，最终内容相同':''} · A ${e(state(row.left))} / B ${e(state(row.right))}</p>
    <details><summary>核对两份摘要</summary><div class="grid">${show(row.left)+show(row.right)}</div></details>
    ${blocked?'':btn('compareDiff','查看 A 与 B 的文本差异',String(i))}
    <div role="status"></div></section>`
}

export function compareDialog(d:Detail,jobs:Job[],valid:()=>boolean,dialog:Dialog){
  const choices=jobs.filter(j=>j.id!==d.job_id&&['completed','answered','sleeping'].includes(j.status))
  dialog('比较两个方案',`<p>只在本机查看已完成答复、证据和文件差异。不会发送材料、执行代码或合并文件。</p>
   <h3>方案 A · ${e(d.assistant_id??label(d.role))}</h3>${pre(d.task.slice(0,120))}
   <label>方案 B · 已加载的会话<select name="other" required><option value="">${choices.length?'请选择另一份答复':'请先完成另一个任务，或加载更多会话'}</option>
   ${choices.map(j=>`<option value="${e(j.id)}">${e(date(j.updated))} · ${e(j.assistant_id??label(j.role))} · ${e(j.title.slice(0,72))} · ${e(j.id.slice(0,8))}</option>`).join('')}
   </select></label>`,'在本机比较',async ({other})=>{
    if(!valid()||!validId(other)||!choices.some(j=>j.id===other))throw Error('会话已变化，请重新选择')
    const b=validateDetail(await post<Detail>('detail',{id:other}),other)
    const request={left:stamp(d),right:stamp(b)}
    const load=async(file?:string)=>{
      const result=await action('local_compare',{...request,file})
      const left=result.left as Side,right=result.right as Side
      if(!valid()||left?.job_id!==d.job_id||right?.job_id!==other||left.version!==d.event||right.version!==b.event||
         left.reply!==d.reply||right.reply!==b.reply||!Array.isArray(result.rows)||result.applied!==false)
        throw Error('比较的答复已更新，请重新核对')
      return {left,right,rows:result.rows as Row[],details:result.details as {file:string;patch?:string;reason?:string}|undefined}
    }
    const {left,right,rows}=await load()
    const conflicts=rows.filter(r=>['conflict','different_base','path','unknown'].includes(r.state)).length
    dialog('方案比较 · 本机只读',`<div id="comparison"><p>共 ${rows.length} 个变更路径，${conflicts} 个需要人工核对。相同文件名会先比对起始副本，再比较结果。核验和本人决定分别保留。</p>
      <div class="grid">${overview('A',left,d.demo)}${overview('B',right,d.demo)}</div>
      ${rows.length?'<h3>按文件对照</h3>'+rows.map(fileCard).join(''):'<p>没有记录到文件变更。</p>'}</div>`)
    const root=document.getElementById('comparison')!
    for(const button of root.querySelectorAll<HTMLButtonElement>('[data-do=compareDiff]')){
      const {file}=rows[Number(button.dataset.arg)]
      const out=button.nextElementSibling as HTMLElement
      button.onclick=async ev=>{
        ev.preventDefault()
        ev.stopPropagation()
        button.disabled=true
        out.textContent='正在重新核对文件…'
        try{
          const {details}=await load(file)
          if(!root.isConnected)return
          if(details?.file!==file)throw Error('文件记录已变化，请重新比较')
          out.innerHTML=details.patch?diffView(details.patch):pre(details.reason)
        }catch(error){out.textContent=String(error)}
        finally{button.disabled=false}
      }
    }
  })
}
