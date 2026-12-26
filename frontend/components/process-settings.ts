import {computeFields,mountCompute} from './compute-fields.js'
import type {Compute} from '../../shared/compute.js'
import {action,type Data,type Detail} from './protocol.js'
import {locale,localize} from './i18n.js'
import {e} from './view.js'
import {retryFields,updateRetryFields,readRetryFields,type RetrySettings} from './retry-settings.js'

type Dialog=(title:string,html:string,caption?:string,submit?:(fields:Record<string,string>)=>Promise<void>)=>void
type Profile={version:number,agents?:string,skills:{id:string,text:string}[]}
type Settings=RetrySettings&{compute:Compute,model:string,effort:string|null,timeout:number,max_turns:number,token_budget:number,idle:boolean,idle_minutes:number,profile?:Profile}
type State={job_id:string,event:number,revision:number,settings_token:string,current:Settings,desired:Settings,
 reopen_limits?:Detail['reopen_limits'],
 pending:string[],assistant?:Profile,can_instruct:boolean,provider:string,live:boolean,change_model:boolean,models:string[],used:number,turns:number}
const text=(zh:string,en:string)=>locale()==='en'?en:zh
const names=()=>({
 compute:text('算力与子代理','Resources and subagents'),model:text('模型','Model'),effort:text('推理档位','Reasoning'),timeout:text('时间提醒（秒）','Time reminder (seconds)'),
 max_turns:text('轮数提醒','Turn reminder'),token_budget:text('Token 提醒','Token reminder'),
 retry_mode:text('自动重试','Auto-retry'),retry_limit:text('重试次数','Retry limit'),
 idle:text('自动休眠','Auto-sleep'),idle_minutes:text('空闲分钟数','Idle minutes'),profile:text('说明与技能','Instructions and skills')
})
function fields(s:State){
 const v=s.desired,labels=names()
 const num=(k:'timeout'|'max_turns'|'token_budget'|'idle_minutes',min:number,max:number)=>
  '<label>'+labels[k]+'<input name="'+k+'" type="number" required min="'+min+'" max="'+max+'" value="'+v[k]+'"></label>'
 const options=[...new Set(['','none','minimal','low','medium','high','xhigh','max','ultra','persistent',v.effort??''])]
 const pending=s.pending.map(k=>labels[k as keyof typeof labels]).join(' · ')
 return `<section id="processSettings">
  <small>${text('只改这项任务。站点、项目与工具权限保持不变。','Only this task changes. Site, project and tool permissions stay the same.')}</small>
  ${pending?`<p role="status">${text('等待生效','Pending')} · ${e(pending)}</p>
   <small>${text('当前使用','Currently using')} <span data-user-content>${e(s.current.model)} · ${e(s.current.effort??'default')}</span></small>
   <button id="discardSettings" type="button">${text('撤销待生效修改','Discard pending edits')}</button>`:''}
  <div class="grid">
   <label>${labels.model}<input name="model" value="${e(v.model)}" autocomplete="off" required maxlength="96" list="processModels" ${s.change_model?'':'readonly'}></label>
   <datalist id="processModels">${s.models.map(m=>'<option value="'+e(m)+'"></option>').join('')}</datalist>
   <label>${labels.effort}<select name="effort">${options.map(level=>
    '<option value="'+e(level)+'" '+(level===(v.effort??'')?'selected':'')+'>'+e(level||text('跟随客户端','Client default'))+'</option>').join('')}</select></label>
  </div>
  ${v.retry_mode?retryFields('process',undefined,v):''}
  ${computeFields()}
  ${s.can_instruct?`<details><summary>${labels.profile} · ${v.profile?e([v.profile.agents?'AGENTS.md':'',...v.profile.skills.map(skill=>skill.id)].filter(Boolean).join(' · ')):text('未启用','Off')}</summary>
    <small>${text('只将勾选的内容用于本任务，站点可以看到这些内容。','Checked content is available to this task and its site.')}</small>
    <div class="wrap">${s.assistant?'<button type="button" id="useProfile">'+text('使用助手最新设置','Use latest assistant settings')+'</button>':''}
     <button id="clearProfile" type="button">${text('本次全部关闭','Turn off for this task')}</button></div>
    <label><input type="checkbox" name="agents_on">AGENTS.md</label>
    <textarea rows="4" maxlength="32768" name="agents" aria-label="AGENTS.md"></textarea>
    <div id="taskSkills"></div><button type="button" id="addTaskSkill">${text('添加技能','Add skill')}</button>
   </details>`:''}
  <details><summary>${text('提醒与空闲休眠','Reminders and auto-sleep')}</summary>
   <small>${text('达到提醒值后终端继续运行。填 0 可关闭对应提醒。','The terminal stays open when a reminder is reached. Enter 0 to turn it off.')}</small>
   <p>${text('已用','Used')} · ${e(s.turns)} ${text('轮','turns')} · ${e(s.used)} Tokens</p>
   <div class="grid">${num('max_turns',0,100000)}${num('token_budget',0,1000000000)}${num('timeout',0,604800)}</div>
   <small>${text('修改时间提醒后，从新设置生效时重新计时。','The timer restarts when the new setting takes effect.')}</small>
   <label><input type="checkbox" name="idle" ${v.idle?'checked':''}>${labels.idle}</label>
   ${num('idle_minutes',1,10000)}
  </details>
  ${s.live?`<p>${text('提醒和空闲设置在当前请求结束后更新。修改模型、档位、算力或说明后，系统会等本轮答复、收回终端控制权并核对完待处理消息，再保存现场并休眠。下次发送时使用新设置。','Reminders and idle settings update between requests. For model, reasoning, resource or instruction changes, the terminal saves and sleeps after the reply, once control is released and pending messages are resolved. The next send uses the new settings.')}</p>`:''}
 </section>`
}
export async function processSettingsDialog(d:Detail,dialog:Dialog,refresh:()=>void){
 const api=(q:Data)=>action('local_process_settings',{job_id:d.job_id,...q})
 const s=await api({op:'get'}) as unknown as State
 if(s.job_id!==d.job_id||!s.settings_token||!s.current||(!s.desired&&!s.reopen_limits?.length))throw Error(text('未能读取本次设置','Could not read task settings'))
 const title=text('本次设置','Task settings')
 const save=async(q:Data)=>{
  const operation_id=crypto.randomUUID()
  const result=await api({revision:s.revision,expected_version:s.event,settings_token:s.settings_token,operation_id,...q})
  if(!result.ok||result.operation_id!==operation_id)throw Error(text('请重新核对保存回执','Check the save receipt'))
  refresh()
 }
 const limits=s.reopen_limits
 if(limits?.length){
  const labels=names(),max={timeout:604800,max_turns:100000,token_budget:1000000000}
  const fields=limits.map(key=>{
   const min=1+Math.max(s.current[key],key==='max_turns'?s.turns:key==='token_budget'?s.used:0)
   return `<label>${labels[key]} · ${text('原提醒值','Previous reminder')} ${e(s.current[key])}
    <input type="number" name="${key}" required min="${min}" max="${max[key]}" placeholder="${min} – ${max[key]}"></label>`
  }).join('')
  dialog(text('调整提醒','Adjust reminders'),`<section id="processSettings">
   <p>${text('已用','Used')} · ${e(s.turns)} ${text('轮','turns')} · ${e(s.used)} Tokens</p>
   <div class="grid">${fields}</div>
   ${limits.includes('timeout')?'<p>'+text('新提醒从下次打开终端开始计时。','The new timer starts when the terminal opens again.')+'</p>':''}
   <small>${text('累计用量保留。也可直接继续此任务。','Usage is preserved. You can also continue without changing these reminders.')}</small>
   </section>`,text('保存提醒','Save reminders'),v=>save({op:'raise_limits',limits:Object.fromEntries(limits.map(k=>[k,Number(v[k])]))}))
  return
 }
 let source:'keep'|'off'|'assistant'|'custom'='keep'
 dialog(title,fields(s),text('保存本次设置','Save for this task'),async v=>{
  const instructions=source==='custom'?{
   schema:'relay-instructions/1',agents:{text:v.agents_on?v.agents:'',enabled:!!v.agents_on},
   skills:[...root.querySelectorAll<HTMLElement>('#taskSkills section')].filter(row=>row.querySelector('input')!.checked)
    .map(row=>({enabled:true,text:row.querySelector('textarea')!.value}))
  }:source==='assistant'?{assistant_version:s.assistant?.version}:source
  await save({op:'set',...readRetryFields(v),compute:compute.value(),model:v.model.trim(),effort:v.effort||null,timeout:Number(v.timeout),
   token_budget:Number(v.token_budget),max_turns:Number(v.max_turns),idle:!!v.idle,idle_minutes:Number(v.idle_minutes),instructions})
 })
 const root=document.querySelector<HTMLElement>('#processSettings')!
 updateRetryFields(root)
 const compute=mountCompute(root,s.desired.compute)
 compute.execution(d.tool_status?.requested?d.tool_status.requested.run==='allow':d.level==='exec'&&!d.command_review)
 const button=(id:string)=>root.querySelector<HTMLButtonElement>('#'+id)!
 if(s.pending.length)button('discardSettings').onclick=()=>{
  dialog(title,'<p>'+text('保留当前设置并撤销尚未生效的修改？','Keep current settings and discard pending edits?')+'</p>',
   text('撤销修改','Discard edits'),()=>save({op:'discard'}))
 }
 if(!s.can_instruct)return
 const skills=root.querySelector<HTMLElement>('#taskSkills')!
 const agents=root.querySelector<HTMLTextAreaElement>('[name=agents]')!
 const enabled=root.querySelector<HTMLInputElement>('[name=agents_on]')!
 const add=(id:string,content:string,open=false)=>{
  const row=document.createElement('section')
  row.innerHTML=localize(`<label><input type="checkbox" checked><span data-user-content>${e(id)}</span></label>
   <details ${open?'open':''}><summary>${text('查看或编辑 SKILL.md','View or edit SKILL.md')}</summary>
    <textarea aria-label="SKILL.md" rows="5" maxlength="32768"></textarea></details>`)
  row.querySelector('textarea')!.value=content
  skills.append(row)
 }
 function show(p?:Profile){
  enabled.checked=!!p?.agents
  agents.value=p?.agents??''
  skills.replaceChildren()
  p?.skills.forEach(skill=>add(skill.id,skill.text))
 }
 show(s.desired.profile)
 agents.oninput=()=>{enabled.checked=!!agents.value.trim();source='custom'}
 enabled.onchange=skills.oninput=()=>{source='custom'}
 button('addTaskSkill').onclick=()=>{
  add(text('新技能','New skill'),'---\nname: my-skill\ndescription: '+text('何时使用此技能','When to use this skill')+'\n---\n\n',true)
  source='custom'
 }
 if(s.assistant)button('useProfile').onclick=()=>{show(s.assistant);source='assistant'}
 button('clearProfile').onclick=()=>{show();source='off'}
}
