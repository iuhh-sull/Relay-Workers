import {action,type Data,type Detail} from './protocol.js'
import {btn,e,pairs} from './view.js'
import {locale,t} from './i18n.js'

type Dialog=(title:string,html:string,caption?:string,submit?:(fields:Record<string,string>)=>Promise<void>)=>void
const names={list_files:'列目录',read_file:'读文件',write_file:'写文件',run:'隔离命令',web_search:'模型公开搜索'}
type Key=keyof typeof names
type Choice={list_files:boolean;read_file:boolean;write_file:boolean;run:'allow'|'confirm'|'off';web_search:boolean}
type State=NonNullable<Detail['tool_status']>&{
  search_block?:string;requested:Choice;effective:Choice;previous?:Choice;max:Choice;editable:boolean;can_reload:boolean;review:boolean
  review_seconds:number;previous_seconds?:number;event:number;revision:number;files:string[];job_id:string;execution_id?:string
  components:string[];packages:string[];defaults:{version:number;choice:Choice|null};structured:boolean
  loopback?:boolean;memory_gib?:number;package_downloads?:boolean
  registry:Record<string,{commands:string[];packages:string[]}>;assistant_id:string;execution:boolean
}
const columns=Object.keys(names) as Key[]
const value=(v:boolean|string)=>typeof v==='boolean'?(v?'开启':'关闭'):v==='allow'?'隔离区内允许':v==='confirm'?'逐条确认':'关闭'
const join=(items:string[])=>items.join(locale()==='en'?', ':'、')
const form=()=>document.querySelector<HTMLFormElement>('#form')!
const read=(k:string)=>form().elements.namedItem(k) as HTMLInputElement
const query=(id:string)=>action('local_task_tools',{job_id:id,op:'get'}) as unknown as Promise<State>
const lease=(s:State)=>({job_id:s.job_id,revision:s.revision,expected_version:s.event,policy_version:s.version,operation_id:crypto.randomUUID()})
const configured=(s:State)=>s.connected?s.effective:s.requested
function rows(s:State){
 return columns.map(k=>{
  const choices=k==='run'?s.max.run==='confirm'?['off','confirm']:['off','confirm','allow']:[false,true]
  const fixed=!s.editable||(k==='run'?s.max.run==='off':!s.max[k])
  const selected=fixed&&s.editable?s.max[k]:k==='run'&&s.max.run==='confirm'&&s.requested.run==='allow'?'confirm':s.requested[k]
  return `<div class="toolRow"><span>${names[k]}<small>${k}</small></span><strong>${s.connected?value(s.effective[k]):'未连接'}</strong>
   <select name="${k}" aria-label="${names[k]}" ${fixed?'disabled':''}>${choices.map(v=>
    `<option value="${v}" ${selected===v?'selected':''}>${value(v)}</option>`).join('')}</select><small data-when="${k}"></small></div>`
 }).join('')
}
function detail(s:State,bundle?:string){
 const denial=s.last_denial
 const title=s.terminal==='desk'?'工作台托管':s.terminal==='standalone'?'独立终端':s.terminal==='legacy'?'旧版进程':'未连接'
 const stage=s.reload?.state
 return `<p>${title} · 授权 v${s.version} · 已开启 ${s.enabled.length} · 待生效 ${s.pending.length}</p>
  ${s.native_exec?'<p><strong>'+t('Codex 原生命令已开启')+'</strong> · <code>exec_command</code> · <code>write_stdin</code></p>':''}
  ${s.parallel_steps?'<small>'+t('独立命令和读取可并行，文件写入按顺序执行。')+'</small>':''}
  ${s.enabled.includes('apply_patch')?'<p>'+t('Codex 补丁引擎')+' · <code>apply_patch</code></p>':''}
  ${s.enabled.includes('view_image')?'<p>'+t('副本看图随读文件权限开启，图片预览会发给当前模型。')+' <code>view_image</code></p>':''}
  ${s.connected&&s.effective.run==='allow'&&!s.native_exec?'<p>'+t('当前终端使用兼容命令。重载此任务可启用新版原生命令。')+'</p>':''}
  ${s.terminal==='legacy'?'<p class="alert">旧进程不会加载新代码。先在原终端回收成果，保留检查点和待发消息，用新版在原站恢复。</p>':''}
  ${denial?`<p class="alert">${t('最近拒绝')} · ${e(t(denial.message))} (${e(denial.reason)})<br>${e(denial.tool)} · ${e(denial.stage)} · ${t(denial.executed===false?'未执行':'请先核对回执')}<br>${e(t(denial.alternative))}</p>`:''}
  ${stage?`<p role="status">${t('重载')} · ${e(t(s.reload?.message??({requested:'等待终端接收',preparing:'核对副本中',applied:'已生效',failed:'未完成，保留原现场'} as Record<string,string>)[stage]??stage))}</p>`:''}
  ${s.command_running?`<p class="alert">命令仍在运行。收紧授权只影响后续调用。${btn('stopToolCommand','中断这条命令',s.execution_id,'danger')}</p>`:''}
  <details><summary>本次副本 · ${s.files.length} 个输入文件</summary><p>更改工具不会添加文件，也不会将宿主目录挂载到沙箱。</p>${s.files.map(f=>`<small data-user-content>${e(f)}</small>`).join('')}</details>
  <div class="toolRow toolHead"><span>工具</span><span>当前有效</span><span>准备更改</span><span>何时生效</span></div>${rows(s)}
  ${s.search_block?`<div class="wrap"><small>${e(t(s.search_block))}</small>${bundle&&s.search_block==='工作区未授权公开搜索，请在项目设置中开启'?btn('workspace','打开项目设置','edit/'+bundle):''}</div>`:''}
  <small>命令能读写副本，若关闭任一文件权限，将同时关闭命令。编辑文件需要同时开启读和写。公开检索由站点提供，已发出的检索无法撤回。</small>
  <label>人工审批等待秒数<input name="review_seconds" type="number" min="1" max="3600" required value="${s.review_seconds}" ${s.editable?'':'disabled'}></label>
  <small>逐条确认时使用。超时拒绝当前命令，助手可继续其他步骤。</small>
  <p class="toolDelta" id="toolDelta" role="status"></p>
  ${s.editable?`<div class="wrap">${btn('resetTools','撤销未应用更改')}${s.previous?btn('previousTools','恢复上次配置'):''}
    ${s.connected?btn('reloadTools','确认重载此任务','','',s.can_reload?'':'请先等待本轮结束、归还控制权并核对回执'):''}</div>
   <label class="ack"><input type="checkbox" name="save_default">也保存为 ${e(s.assistant_id)} 后续任务默认值</label>
   <small>默认值只在新任务选定的范围内生效，不自动授权新文件或命令。</small>
   ${s.defaults.choice?btn('resetToolDefault','清除助手工具默认值'):''}
   <label class="ack" id="toolConsent" hidden><input type="checkbox" name="consent">我已核对本次新增权限及影响</label>`:''}
  <details><summary>执行环境、MCP 与组件</summary>
   ${pairs([['box MCP',join(s.declared)||'尚无声明'],['客户端入口',s.code_entries?.length?join(s.code_entries.map(x=>x.name+' ('+x.call_type+')')):s.adapter??'待检查'],['命令隔离',s.execution?'可用':'未就绪'],
     ['沙箱内存',s.memory_gib?s.memory_gib+' GiB':'待检查'],['命令网络',!s.connected?'待终端连接':s.package_downloads?'私有回环和白名单下载':s.loopback?'仅本沙箱 TCP 回环 · 无外网':'断网 · 不提供网络连接'],['模型 API','限已确认站点 · 不提供给命令'],['基础组件',join(s.components)||'待终端连接']])}
   <p>组件安装与执行授权分开管理。命令开启时可以使用镜像中的所有程序。更换镜像后请重载本任务。</p>
   ${Object.entries(s.registry??{}).map(([name,spec])=>{
     const missing=spec.commands.filter(n=>!s.components.includes(n))
     return `<p><strong>${e(name)}</strong> · ${e(join(spec.commands))} · ${missing.length?t('缺少')+' '+e(join(missing)):t('已安装')}<br><small>${t('依赖')} ${e(join(spec.packages))} · ${t('副本内执行')} · ${t('需要命令授权')}</small></p>`
   }).join('')}
  </details><div class="wrap">${btn('taskTools','刷新检查')}${btn('components','查看组件登记')}</div>`
}
let loaded:State|undefined
function choice(s:State){
 const next={...s.requested}
 for(const k of columns){
  if(k==='run')next.run=read(k).value as Choice['run']
  else next[k]=read(k).value==='true'
 }
 if(!next.list_files||!next.read_file||!next.write_file)next.run='off'
 return next
}
function update(s:State){
 const c=choice(s),changes:string[]=[],added:string[]=[]
 read('run').value=c.run
 read('run').disabled=!s.editable||s.max.run==='off'||!c.list_files||!c.read_file||!c.write_file
 for(const k of columns){
  if(c[k]!==s.requested[k]){
   changes.push(t(names[k])+' '+t(value(s.requested[k]))+' → '+t(value(c[k])))
   if(c[k]&&c[k]!=='off'&&(k!=='run'||c.run==='allow'||s.requested.run==='off'))added.push(names[k])
  }
  const reload=k!=='web_search'&&!!c[k]&&c[k]!=='off'&&(!s.declared.includes(k)||k==='run'&&((c.run==='confirm')!==s.structured||!s.execution))
  form().querySelector<HTMLElement>('[data-when="'+k+'"]')!.textContent=t(!s.connected?'下次启动':reload?'需重载':c[k]===configured(s)[k]?'已生效':'下次调用')
 }
 if(Number(read('review_seconds').value)!==s.review_seconds)changes.push(t('调整审批超时'))
 document.getElementById('toolDelta')!.textContent=changes.join(locale()==='en'?', ':'，')||t('当前没有未应用的更改')
 const consent=document.getElementById('toolConsent')
 if(consent){
  consent.hidden=!added.length
  read('consent').required=!!added.length
  read('consent').checked=false
 }
}
export async function taskToolDialog(d:Detail,op:string,dialog:Dialog,refresh:()=>void){
 const id=d.job_id
 const rec=async(q:Data)=>{
  const r=await action('local_task_tools',q)
  if(r.ok!==true||r.operation_id!==q.operation_id)throw Error('授权回执未确认，请刷新工具状态')
  refresh()
  await taskToolDialog(d,'taskTools',dialog,refresh)
 }
 if(op!=='taskTools'){
  const s=loaded
  if(!s||s.job_id!==id)throw Error('任务已变化，请重新打开工具')
  if(op==='previousTools'||op==='resetTools'){
   const previous=op==='previousTools'
   const c=previous?s.previous:s.requested
   if(c)for(const k of columns)read(k).value=String(c[k])
   read('review_seconds').value=String((previous?s.previous_seconds:undefined)??s.review_seconds)
   read('save_default').checked=false
   update(s);return
  }
  const base=lease(s)
  if(op==='resetToolDefault')return dialog('清除助手工具默认值','<p>仅影响后续新任务，已启动任务不变。</p>','确认清除',()=>rec({...base,op:'reset_default',default_version:s.defaults.version}))
  if(op==='stopToolCommand')return dialog('中断运行中的命令','<p>可能留下部分写入。请先核对执行证据和副本，避免重复执行。</p>','确认中断',()=>rec({...base,op:'interrupt',confirmed:true,execution_id:s.execution_id}))
  return dialog('只重载当前任务','<p>仅使用已应用的授权。保存副本、消息队列、回执和检查点，核对新环境后才切换。失败时保留原终端，已撤销权限保持关闭。</p><p>会在原站发起一次接续请求，可能计费。已答复的任务等待新指令，待输入的任务只继续未执行的步骤。</p>','保存并重载',()=>rec({...base,op:'reload',confirmed:true}))
 }
 const s=await query(id)
 loaded=s
 const base=lease(s)
 dialog('本次工具',detail(s,d.bundle),'应用到当前任务',s.editable?async()=>{
  await rec({...base,op:'set',choice:choice(s),review_seconds:Number(read('review_seconds').value),
   confirmed:read('consent').checked,save_default:read('save_default').checked,default_version:s.defaults.version})
 }:undefined)
 for(const k of [...columns,'review_seconds'])read(k).onchange=()=>update(s)
 update(s)
}
