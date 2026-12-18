import {scopeSelection} from './scope-files.js'
import {action,post,type Detail} from './protocol.js'
import {e,pre} from './view.js'
import {localize,t} from './i18n.js'
import {fileProgress} from './file-progress.js'
import {copyPresetMarkup,selectFullCopy,showCopyPreset} from './copy-permissions.js'

type Dialog=(title:string,html:string,caption?:string,submit?:(fields:Record<string,string>)=>Promise<void>)=>void
import {copyQueue,chosenCopies} from './copy-queue.js'
import {submissionBody} from './submissions.js'
export {chosenCopies} from './copy-queue.js'
const levels=['text','read','write','exec']
const modes=[
 ['text','仅文字','不提供文件副本和命令权限。'],
 ['exec','副本内执行 · 测试或建模','在副本中读写文件和执行命令。原项目不挂载。可在资源设置中单独开启软件源下载。'],
 ['read','只读副本 · 审阅','只列出和读取选定副本。不能写文件或执行命令。'],
 ['write','读写副本 · 写代码','可以从空目录开始写代码或修改所选副本。不能执行命令。']
]
export function scopeFields(demo=false,sample=false){
 return `<section class="scopeBox">
    ${demo?'':copyPresetMarkup('taskFull')}
    <label>${demo?'演练范围':'本次权限'}<select name="access">${modes.map(([value,name])=>
      `<option value="${value}" ${demo&&value==='research'?'hidden disabled':''} ${sample&&value==='exec'?'selected':''}>${demo&&value==='exec'?'统计结果与 summary.md':name}</option>`).join('')}</select></label>
    <p id="scopeHint" role="status"></p>
    ${demo?'':`<section id="commandScope" hidden>
      <label class="ack"><input name="command_review" type="checkbox" value="yes">执行命令前逐条确认</label>
      <div id="localRules" hidden>
        <small>没有规则时每条命令都问你。拒绝后助手可继续其他工作。读写副本仍按本次权限执行。</small>
        <details><summary>可选 · 为本任务粘贴 Codex .rules</summary>
          <div class="wrap">
          <label class="ack"><input type="checkbox" data-rule="pwd">查看当前目录</label>
          <label class="ack"><input type="checkbox" data-rule="ls">列出文件</label>
          <label class="ack"><input type="checkbox" data-rule="pytest">运行 pytest 测试</label></div>
          <small>模板按程序前缀批准，pytest 会运行副本中的代码。</small>
          <label>本机规则<textarea name="command_rules" rows="4" maxlength="32768" spellcheck="false" placeholder='prefix_rule(pattern=["pwd"], decision="allow")'></textarea></label>
          <small>allow 自动允许，forbidden 禁止，prompt 或未匹配时询问。规则按参数前缀匹配，不会分析脚本内容。解析失败时仅拒绝本条。规则不发给站点。</small>
        </details>
      </div></section>`}

    ${demo?'':`<label class="ack"><input type="checkbox" name="public_search" value="yes"> 允许公开搜索</label>
    <small>由所选站点检索公开网页。公开检索和命令下载依赖分开设置。</small>` }
    ${copyPicker(demo)}
   </section>`
}
function copyPicker(demo=false,binding=false){
 return `    <div id="copyPicker" ${binding?'':'hidden'}>
    <div class="copyDrop" id="dropCopies">拖入文件或文件夹，可分多次追加
     <div class="wrap">
      <label class="pickFile">选择文件夹<input id="inputFolder" type="file" webkitdirectory multiple></label>
      <label class="pickFile">追加文件<input id="inputCopies" type="file" multiple></label>
      <button id="clearCopies" type="button">清空选择</button>
     </div>
     <small>浏览器上传限 500 个文件、单个 32 MiB、合计 64 MiB。更大项目请用首页「导入工作区 → 副本容量」。</small>
     <div class="wrap">
      <button id="autoIgnoreOversize" type="button" hidden>跳过超限文件并生成 .relayignore</button>
      <button id="undoIgnoreOversize" type="button" hidden>撤销自动筛选</button>
      <button id="downloadIgnore" type="button" hidden>下载 .relayignore</button>
     </div>
     <small id="skipHint" role="status"></small>
    </div>
    <label>统一加目录前缀<input id="copyPrefix" maxlength="160" placeholder="例如 src 或 samples/data"></label>
    <p>从项目根目录选择文件夹，自动应用各级 .gitignore、.relayignore 和 .relayprivacy。单独选文件时不会读取未选中的规则。</p>
    <div class="wrap">
     <label class="pickFile">导入忽略文件<input id="ignoreFile" type="file"></label>
     <button type="button" id="removeIgnore" hidden>移除导入规则</button>
     <small id="ruleStatus" role="status"></small>
    </div>
    <label>本次额外忽略 · 每行一条<textarea id="copyIgnore" rows="3" placeholder="private/&#10;*.log&#10;cache/**" spellcheck="false"></textarea></label>
    <small>支持 Git 忽略语法。规则仅在本机解析，排除项不读正文、不交付。请核对已载入的规则份数和下方清单。</small>
    <label class="ack"><input type="checkbox" name="mask_identity" value="yes">仅本单遮蔽副本里的邮箱、电话和身份号码</label>
    <small>用占位符替换命中的文字后再交给助手，原文件不变。密钥、私钥和用户目录仍会阻止提交。</small>
    <small id="copyError" role="status"></small><div id="copyCount" role="status"></div><div id="copyNames"></div>
    <section id="copyNotesPreview" hidden><h4></h4><pre></pre></section>
    <p>${demo?'请只使用合成示例。演练只在本机处理文字和数字。':'只交付勾选的副本。助手能读到其中的内容，工具结果可能发往模型站点。成果留待主端审核。'}</p></div>`
}
export function bindDraftDialog(d:Detail,dialog:Dialog,form:HTMLFormElement,check:()=>void,refresh:()=>void){
 if(!d.can_bind||d.status!=='awaiting_confirmation')throw Error('请在空白副本草稿中选择本地目录')
 let changes=0
 const bundle=d.project??'bundle-'+d.job_id.replaceAll('-','')
 dialog('绑定本地目录',`<p>为当前草稿保存一份本机副本。主端可在后续任务中用项目包名称引用这份副本。原目录保持不变。</p>
  ${d.task_scope?.access==='text'?'<p>草稿尚未选择文件工具，绑定后默认只读。</p>':''}
  <label>项目包名称<input name="bundle" maxlength="64" required pattern="[A-Za-z0-9_\\-]{1,64}" value="${e(bundle)}" ${d.project?'readonly':''}></label>
  <section class="scopeBox">${copyPicker(false,true)}</section>`,'绑定到此草稿',async fields=>{
   check()
   const when=changes
   const files=await chosenCopies(form,'read',true)
   const {encode}=await submissionBody({job_id:d.job_id,expected_version:d.event,revision:d.revision,
    files,bundle:fields.bundle,mask_identity:fields.mask_identity==='yes'})
   if(!encode||changes!==when)throw Error('副本选择已变化，请重新核对')
   check()
   const operation=crypto.randomUUID()
   const receipt=await fileProgress('正在上传到本机并绑定副本…',()=>post('bind',{},encode(operation)))
   if(receipt.ok!==true||receipt.operation_id!==operation||receipt.job_id!==d.job_id||receipt.bundle!==fields.bundle||
      receipt.revision!==d.revision+1||receipt.version!==d.event+1)throw Error('未收到匹配的绑定回执，请核对草稿')
   refresh()
  })
 const fields=form.querySelector<HTMLElement>('#fields')!
 fields.oninput=fields.onchange=()=>{changes++}
 copyQueue(form,()=>{})
}
export function wireScope(form:HTMLFormElement,demo=false,compute?:{execution:(allow:boolean)=>void;allEnabled:()=>boolean}){
 const get=(name:string)=>form.elements.namedItem(name) as HTMLSelectElement
 const picker=form.querySelector<HTMLInputElement>('#inputCopies')!
 const folder=form.querySelector<HTMLInputElement>('#inputFolder')!
 for(const opt of form.querySelectorAll<HTMLInputElement>('[data-rule]')){
  opt.onchange=()=>{
   const rules=form.querySelector<HTMLTextAreaElement>('[name=command_rules]')!
   const line='prefix_rule(pattern=["'+opt.dataset.rule+'"], decision="allow")'
   const lines=rules.value.split('\n')
   if(opt.checked){if(!lines.includes(line))rules.value+=(rules.value?'\n':'')+line}
   else rules.value=lines.filter(l=>l!==line).join('\n')
  }
 }
 const access=get('access'),role=get('role')
 const commands=form.querySelector<HTMLElement>('#commandScope')
 const confirm=form.querySelector<HTMLInputElement>('[name=command_review]')
 const full=form.querySelector<HTMLButtonElement>('#taskFull')
 const search=form.querySelector<HTMLInputElement>('[name=public_search]')
 const preset=()=>{
  compute?.execution(access.value==='exec'&&!confirm?.checked)
  if(full&&search)showCopyPreset(full,access.value==='exec'&&!confirm?.checked&&search.checked&&!!compute?.allEnabled(),
    !search.disabled&&[...access.options].some(o=>o.value==='exec'&&!o.disabled))
 }
 form.querySelector('#run-profile')?.addEventListener('change',preset)
 for(const id of ['team','studio','defaults'])form.querySelector('#run-'+id)?.addEventListener('click',preset)
 if(full)full.onclick=()=>{selectFullCopy(form)}
 if(search)search.onchange=preset
 const scheduled=form.querySelector<HTMLInputElement>('[name=scheduled]')
 const inline=form.querySelector<HTMLInputElement>('[name=inline_preview]')
 if(scheduled&&inline)scheduled.onchange=()=>{
  inline.disabled=scheduled.checked
  if(scheduled.checked)inline.checked=false
 }
 const ruleFields=()=>{
  preset()
  if(!commands||!confirm)return
  commands.hidden=access.value!=='exec'
  confirm.disabled=commands.hidden
  const hidden=commands.hidden||!confirm.checked
  form.querySelector<HTMLElement>('#localRules')!.hidden=hidden
  form.querySelector<HTMLTextAreaElement>('[name=command_rules]')!.disabled=hidden
 }
 if(confirm)confirm.onchange=ruleFields
 const update=()=>{
  const reviewer=role.value==='reviewer'
  for(const o of access.options)o.disabled=o.hasAttribute('data-above-limit')||reviewer&&['exec','write'].includes(o.value)
  if(access.selectedOptions[0]?.disabled)access.value=visible()&&![...access.options].find(o=>o.value==='read')?.disabled?'read':'text'
  ruleFields()
  const files=['read','write','exec'].includes(access.value)
  form.querySelector<HTMLElement>('#copyPicker')!.hidden=!files
  picker.disabled=folder.disabled=!files
  const hint=form.querySelector<HTMLElement>('#scopeHint')!
  hint.textContent=t(demo?(access.value==='text'||access.value==='read'?'仅统计文字和数字。':'本机生成 summary.md，不运行命令。'):modes.find(o=>o[0]===access.value)![2])
  hint.classList.toggle('alert',access.value==='exec'&&!demo)
 }
 const visible=copyQueue(form,update)
 role.onchange=access.onchange=update
 update()
}
export async function editTaskScope(d:Detail,dialog:Dialog,refresh:()=>void,index?:string){
 const scope={job_id:d.job_id,revision:d.revision,expected_version:d.event}
 const items=d.inputs??[]
 if(index!==undefined){
  const file=items[Number(index)]
  if(!file?.text)throw Error('只可预览清单内的文字副本')
  dialog('本机预览 · '+file.file,`<p>SHA-256　${e(file.sha256)}</p><div id="previewContent"></div>`)
  const target=document.getElementById('previewContent')!
  // Release the interaction lock immediately. Dismissing this preview detaches
  // its target, so a slow response cannot reopen it or replace a newer one.
  void fileProgress('正在读取并校验文件…',async()=>{
   const result=await action('local_task_scope',{...scope,op:'preview',file:file.file,sha256:file.sha256})
   if(!target.isConnected)return
   if(result.sha256!==file.sha256||typeof result.text!=='string')throw Error(t('副本已变更，请重新核对'))
   target.innerHTML=localize((result.truncated?'<p class="alert">仅显示前 65536 个字符，授权时包含完整文件。</p>':'')+pre(result.text))
  },target).catch(err=>{
   if(target.isConnected){
    target.setAttribute('role','alert')
    target.textContent=t('无法预览文件，请重新核对。')+' '+t(String(err))
   }
  })
  return
 }
 const selection=scopeSelection(d)
 const current=d.level||'text'
 const hasSearch=d.network==='public-search'
 dialog('缩小本次权限',`<p>移除的权限和副本无法在此任务重新加入。缩小范围后需要再次核对。</p>
  <label>保留的权限<select name="level">${modes.filter(([key])=>levels.includes(key)&&levels.indexOf(key)<=levels.indexOf(current))
    .map(([key,name])=>`<option value="${key}" ${key===current?'selected':''}>${name}</option>`).join('')}</select></label>
  ${hasSearch?'<label class="ack"><input type="checkbox" name="search" value="yes" checked>允许公开检索</label>':''}
  ${d.task_scope?.fallback?'<label class="ack"><input type="checkbox" name="backup" value="yes" checked>保留'+(d.auto_destinations?.length?'本人选择的自动切站范围':'本人另行确认的接力选项')+'</label>':''}
  ${d.instruction_issue?'<p class="alert">已取消勾选项目说明文件。保存前请核对保留的材料。</p>':''}
  <div id="keptFiles">${selection.html}</div>`,
  '保存并重新核对',async v=>{
   const result=await action('local_task_scope',{...scope,op:'narrow',operation_id:crypto.randomUUID(),
    level:v.level,search:v.search==='yes',keep_backup:v.backup==='yes',
    files:v.level==='text'?[]:selection.selected()})
   if(result.job_id!==d.job_id||result.revision!==d.revision+1)throw Error('未收到匹配的授权回执')
   refresh()
  })
 const select=document.querySelector<HTMLSelectElement>('#fields [name=level]')!
 const kept=document.getElementById('keptFiles')!
 selection.mount(kept)
 select.onchange=()=>{kept.hidden=select.value==='text'}
}
