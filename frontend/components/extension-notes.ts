import {action,isRecord,type Data} from './protocol.js'
import {btn,e,label,pairs,pre,structured} from './view.js'

type Fields=Record<string,string>
type Dialog=(title:string,html:string,caption?:string,submit?:(fields:Fields)=>Promise<void>)=>void
type Context={assistant_id:string,version:number,dialog:Dialog,refresh:()=>void}
const name=/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,95}$/
const hash=/^[a-f0-9]{64}$/
const forbidden=/(?:^|\/)(?:\.|(?:credentials?|auth|settings|secrets?|passwords?|tokens?|config\.toml|id_rsa|id_ed25519|con|prn|aux|nul|com\d|lpt\d)(?:\.|\/|$))|[<>:"\\|?*\x00-\x1f\x7f]|[. ](?:\/|$)/i
const safe=(v:string)=>!!v&&v===v.trim()&&!v.startsWith('/')&&!v.includes('//')&&!forbidden.test(v)
const pathOk=(path:string)=>path.length<=180&&safe(path)&&/\.md$/i.test(path)
const identity=(id:string)=>id==='default'?'默认助手':id
const applies='新建任务时，在「项目归组与说明」填入同一项目编号，选择已授权说明和对应文件副本。普通附件不会自动加载说明。'
const digest=async(bytes:ArrayBuffer)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),
  n=>n.toString(16).padStart(2,'0')).join('')
const title=(ctx:Context,text:string)=>text+' · '+identity(ctx.assistant_id)
const when=(expiresAt:unknown)=>new Date(Number(expiresAt)).toLocaleString('zh-CN',{hour12:false})
const manifestOf=(entry:Data)=>isRecord(entry.manifest)?entry.manifest:{}

// Bytes never leave this function. Only the path, user-supplied description
// and two different digests are needed for registration and permission checks.
export async function noteManifest(file:File,v:Fields){
  if(!file||!file.size||file.size>32768||!/\.md$/i.test(file.name))throw Error('请选一个非空的 .md 文件，最大 32 KiB')
  const id=v.id.trim(),version=v.version.trim(),resource=v.resource
  if(!name.test(id))throw Error('编号须以字母或数字开头，可包含 _ . @ 和 -，至多 96 字符')
  if(!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version))throw Error('请填写固定版本，例如 1.0.0')
  if(!['skill','rules'].includes(v.kind))throw Error('请选择说明型 Skill 或 Markdown 规则')
  if(!pathOk(resource)||resource.split('/').at(-1)!==file.name)
    throw Error('请用项目相对路径，末尾文件名须与选定文件完全相同，最多 180 字符')
  const bytes=await file.arrayBuffer()
  if(bytes.byteLength!==file.size)throw Error('文件大小已变化，请重新选择')
  let text=''
  try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes)}catch{throw Error('文件必须使用 UTF-8 编码')}
  if(!text.trim()||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\r(?!\n)/.test(text))throw Error('说明须为有效的 Markdown 纯文本')
  return {id,kind:v.kind,version,source:'project',sha256:await digest(bytes),description:v.description.trim(),
    dependencies:[],files:[resource],scripts:[],permissions:['read'],environment:[],tools:[],network:[],paths:[],components:[]}
}

export function noteRegistration(ctx:Context){
  const {assistant_id,dialog,version}=ctx
  dialog(title(ctx,'登记项目说明'),`<p>请选择一份已核对的说明。浏览器只在本页读取文件和计算摘要。仅把清单提交给本机工作台，不上传正文，不改动文件。</p>
    <label>Markdown 文件 · UTF-8，最大 32 KiB<input id="noteFile" type="file" accept=".md" required></label>
    <label>项目内相对路径<input required name="resource" maxlength="180" placeholder="例如 docs/SKILL.md"></label>
    <div class="grid"><label>扩展编号<input name="id" required maxlength="96" placeholder="例如 review-notes"></label>
    <label>固定版本<input name="version" value="1.0.0" required maxlength="64"></label></div>
    <label>说明类型<select name="kind"><option value="skill">说明型 Skill</option><option value="rules">Markdown 规则</option></select></label>
    <label>用途说明（可选，写入清单）<input name="description" maxlength="2000" placeholder="例如 核对代码审查约定"></label>
    <small>${applies}</small>`,'预览清单',async v=>{
    const file=picker.files?.[0]
    if(!file)throw Error('请先选择说明文件')
    const manifest=await noteManifest(file,v)
    const unchanged=()=>{
      const form=picker.form&&new FormData(picker.form)
      if(!picker.isConnected||picker.files?.[0]!==file||!form||Object.entries(v).some(([k,s])=>form.get(k)!==s))
        throw Error('文件或填写内容已变化，请重新预览')
    }
    unchanged()
    const preview=await action('local_extensions',{assistant_id,op:'preview',manifest})
    const expected=await digest(new TextEncoder().encode(JSON.stringify(manifest)).buffer)
    unchanged()
    if(preview.assistant_id!==assistant_id||preview.version!==version||preview.digest!==expected||preview.next!==manifest.version)
      throw Error('清单预览与当前助手或版本不符，请刷新后重新核对')
    if(preview.previous===manifest.version)throw Error(preview.requiresApproval?
      '同一版本的清单已有变更，请提高版本号再登记':'此版本已登记，请在列表查看状态或申请读取权限')
    const operationId=crypto.randomUUID()
    dialog(title(ctx,'核对项目说明'),`<p>登记后保持停用。仅声明读取此文件，启用和授权需要分别确认。</p>
      ${pairs([['扩展',manifest.id],['类型',manifest.kind==='skill'?'说明型 Skill':'Markdown 规则'],['原版本',preview.previous??'首次登记'],
        ['新版本',manifest.version],['来源','项目副本'],['相对路径',manifest.files[0]],['大小',file.size+' 字节'],
        ['用途说明',manifest.description||'未填写'],['文件 SHA-256',manifest.sha256],['清单摘要',expected]])}
      <details><summary>变更与依赖</summary>${structured(preview.changes)}</details>
      <details><summary>完整清单</summary>${pre(JSON.stringify(manifest,null,2))}</details>`,'确认登记',async()=>{
      const result=await action('local_extensions',{assistant_id,op:'stage',manifest,operationId,expectedVersion:version})
      if(result.assistant_id!==assistant_id||result.version!==version+1||!isRecord(result.item)||
        result.item.digest!==expected||result.item.enabled!==false||manifestOf(result.item).id!==manifest.id)
        throw Error('登记回执与预览不符，请刷新后核对')
      ctx.refresh()
      dialog(title(ctx,'项目说明已登记'),`<p>${e(manifest.id)} · ${e(manifest.version)} 已停用。请在扩展列表核对并启用，随后检查授权并申请读取。</p><p>${applies}</p>`)
    })
  })
  const picker=document.querySelector<HTMLInputElement>('#fields #noteFile')!
  picker.onchange=()=>{
    const file=picker.files?.[0]
    const field=(k:string)=>picker.form!.elements.namedItem(k) as HTMLInputElement
    field('resource').value=file?.name??''
    if(!field('id').value&&file){
      const stem=file.name.replace(/\.md$/i,'')
      if(name.test(stem))field('id').value=stem
    }
  }
}

function noteIssue(item:Data){
  const m=manifestOf(item)
  if(m.kind!=='skill'&&m.kind!=='rules')return '需要受信任的宿主适配器。登记或启用不会启动第三方程序。'
  if(!Array.isArray(m.files)||m.files.length!==1||typeof m.files[0]!=='string'||!pathOk(m.files[0]))
    return '项目说明只接受一个可授权的 Markdown 相对路径。其他文件需要独立适配器。'
  if(!Array.isArray(m.scripts)||!Array.isArray(m.dependencies)||m.scripts.length||m.dependencies.length)
    return '带脚本或依赖的扩展无法作为独立项目说明加载。'
  if(!Array.isArray(m.permissions)||!m.permissions.includes('read'))return '清单缺少读取权限。请核对版本和权限变化。'
  if(typeof m.sha256!=='string'||!hash.test(m.sha256)||typeof item.digest!=='string'||!hash.test(item.digest)||
    typeof m.id!=='string'||!name.test(m.id))return '扩展编号或摘要不完整，请刷新。'
}
export function noteAvailability(item:Data){
  const m=manifestOf(item),issue=noteIssue(item)
  const reason=item.loaded?'本进程有加载回执。请单独核对当前项目与站点的授权。':item.reason
  return `<small>${e(reason)}</small>
    ${issue?`<p>${e(issue)}</p>`:`<p>项目说明 · ${e((m.files as string[])[0])}</p>
      <div class="wrap">${btn('requestGrant','检查与申请读取',String(m.id))}</div>`}`
}

export function noteScope(item:Data,project:string,provider:string){
  const problem=noteIssue(item)
  if(problem)throw Error(problem)
  if(!/^[A-Za-z0-9_-]{1,64}$/.test(project)||!safe(project))throw Error('请填写项目副本编号，不能使用目录或通配符')
  if(!/^[a-z][a-z0-9_-]{1,30}$/.test(provider))throw Error('请选择一个站点')
  const m=manifestOf(item)
  return {project,provider,source:'project',tool:String(m.id),operation:'read',purpose:'task-instructions',
    resource:(m.files as string[])[0],digest:String(item.digest)}
}

function matchScope(actual:unknown,expected:Data){
  return isRecord(actual)&&Object.keys(actual).length===Object.keys(expected).length&&
    Object.entries(expected).every(([key,value])=>actual[key]===value)
}
export {digest as noteDigest,matchScope as matchesNoteScope}
async function checkEntry(ctx:Context,prior:Data,builtin=false){
  const {assistant_id}=ctx,id=manifestOf(prior).id
  const result=await action('local_extensions',{op:'inspect',assistant_id,id})
  const item=result.item
  if(result.assistant_id!==assistant_id||result.version!==ctx.version||!isRecord(item)||!builtin&&noteIssue(item)||
    item.digest!==prior.digest||item.generation!==prior.generation||item.enabled!==prior.enabled||
    JSON.stringify(item.manifest)!==JSON.stringify(prior.manifest))
    throw Error('扩展版本或状态有变化，请刷新后重新核对')
  if(item.loaded!==prior.loaded)ctx.refresh()
  return item
}
async function allowedSites(assistant_id:string,metadata=false){
  const result=await action('local_assistant_ceiling',{op:'get',assistant_id})
  if(result.assistant_id!==assistant_id||!Array.isArray(result.sites)||!(result.policy===null||isRecord(result.policy)))
    throw Error('未能读取助手权限上限，请刷新后重试')
  const p=result.policy
  if(!metadata&&p?.max_access==='text')throw Error('本助手仅允许文字任务，无法加载项目副本中的说明')
  if(p&&!['text','read','write','exec'].includes(String(p.max_access)))throw Error('无法核对助手的文件权限上限')
  const allow=p?.providers
  const sites=result.sites.filter(isRecord).filter(site=>typeof site.id==='string'&&typeof site.site==='string'&&
    (!p||allow===null||Array.isArray(allow)&&allow.includes(site.id)))
  if(!sites.length)throw Error('没有符合助手权限上限的可用站点')
  return sites
}

export async function noteGrant(ctx:Context,prior:Data,builtin?:Data,task?:{project?:string,provider:string}){
  const {assistant_id,dialog}=ctx
  const verify=(entry:Data)=>checkEntry(ctx,entry,!!builtin)
  const sitesFor=()=>allowedSites(assistant_id,!!builtin&&manifestOf(prior).kind==='hook')
  const [item,sites]=await Promise.all([verify(prior),sitesFor()])
  const m=manifestOf(item)
  if(builtin&&(builtin.digest!==item.digest||!Array.isArray(m.tools)||m.tools.length!==1||
     !Array.isArray(m.permissions)||m.permissions.length!==1||typeof builtin.purpose!=='string'))throw Error('请核对本机工具版本')
  const purpose=builtin?String(builtin.purpose):'task-instructions'
  const resource=String(builtin?(m.tools as string[])[0]:(m.files as string[])[0])
  const intro=builtin?String(m.description):'核对该助手在指定项目和站点能否读取说明。此处只检查授权，不读取项目文件。'
  dialog(title(ctx,builtin?'检查本机工具授权':'检查项目说明授权'),`<p>${e(intro)}</p>
    ${pairs([['扩展',String(m.id)+' · '+m.version],['状态',item.enabled?'已启用':'已停用'],[builtin?'本机工具':'文件',resource],['清单摘要',item.digest]])}
    <label>项目编号 · 与新任务一致<input required name="project" value="${e(task?.project)}" maxlength="64" placeholder="例如 example"></label>
    <label>指定站点<select required name="provider"><option value="">请选择一个站点</option>
      ${sites.map(s=>`<option value="${e(s.id)}" ${s.id===task?.provider?'selected':''}>${e(label(String(s.id)))} · ${e(s.site)}</option>`).join('')}</select></label>
    <small>${builtin?'仅处理这个助手、项目和站点的任务，不联网，不会给模型添加工具。':applies}</small>`,'检查授权',async v=>{
    if(!/^[A-Za-z0-9_-]{1,64}$/.test(v.project)||!safe(v.project))throw Error('请填写项目编号，不能使用目录或通配符')
    const scope=builtin?{project:v.project,provider:v.provider,source:String(m.kind),tool:String(m.id),
      operation:(m.permissions as string[])[0],resource,purpose,digest:String(item.digest)}:noteScope(item,v.project,v.provider)
    const site=sites.find(s=>s.id===v.provider)
    if(!site)throw Error('请重新核对站点')
    const [live,perms]=await Promise.all([verify(item),action('local_permissions',{assistant_id,op:'list'})])
    if(perms.assistant_id!==assistant_id||!Number.isSafeInteger(perms.version)||!Array.isArray(perms.items))
      throw Error('无法核对当前助手的权限记录')
    const matching=perms.items.filter(isRecord).filter(g=>matchScope(g.scope,scope))
    const existing=matching.find(g=>g.status!=='revoked'&&Number(g.expiresAt)>Date.now())
    const active=existing?.status==='active'&&existing.effective===true
    const state=active?(builtin?'本机工具授权有效':'读取授权有效'):existing?'已有申请，待本人批准':
      !matching.length?'尚无此范围授权':matching.at(-1)?.status==='revoked'?'原授权已撤销':'原授权已过期'
    const reason=!live.enabled?'扩展已停用。请先在扩展列表核对并启用。':
      active?(builtin?'本机工具授权有效，请在相应任务的扩展页查看使用记录。':'新任务的副本还需包含相同路径和文件摘要。是否实际加载请核对任务回执。'):
      existing?'请到权限中心核对已有申请。':'请填写到期时间，提交后仍需本人到权限中心批准。'
    const details=pairs([['项目副本',scope.project],['站点',scope.provider+' · '+site.site],['来源',builtin?scope.source:'项目副本（project）'],
      ['扩展',scope.tool],['操作',builtin?scope.operation:'仅读取（read）'],['用途',builtin?scope.purpose:'任务说明（task-instructions）'],['资源',scope.resource],
      [builtin?'实现 SHA-256':'文件 SHA-256',m.sha256],['清单摘要',scope.digest],['已有期限',existing?when(existing.expiresAt):undefined]])
    const summary=`<p>${reason}</p>${builtin?'<p>'+e(intro)+'</p>':''}${details}`
    if(existing||!live.enabled)return dialog(title(ctx,state),summary)
    const operationId=crypto.randomUUID()
    dialog(title(ctx,state),summary+`<label>到期时间 · 本机时区<input type="datetime-local" name="expiresAt" required></label>
      <small>${builtin?'申请只用于本机检查，不会授权命令或外发。':'授权后，说明正文可随本人批准的任务发往该站。申请不会发送文件，也不会授予写入或命令权限。'}</small>`,builtin?'提交工具申请':'提交读取申请',async fields=>{
      const expiresAt=new Date(fields.expiresAt).getTime()
      if(!Number.isSafeInteger(expiresAt)||expiresAt<=Date.now())throw Error('请填写将来的到期时间')
      const [latest,allowed]=await Promise.all([verify(item),sitesFor()])
      if(!latest.enabled||!allowed.some(s=>s.id===scope.provider&&s.site===site.site))
        throw Error('站点或扩展已变化，请重新核对')
      const receipt=await action('local_permissions',{op:'request',assistant_id,scope,expiresAt,
        expectedVersion:perms.version,operationId})
      const grant=receipt.item
      if(receipt.assistant_id!==assistant_id||receipt.version!==Number(perms.version)+1||!isRecord(grant)||
        !matchScope(grant.scope,scope)||grant.status!=='pending'||grant.expiresAt!==expiresAt||!grant.id)
        throw Error('申请回执不符，请在权限中心核对')
      dialog(title(ctx,'待本人批准'),`<p>已提交${builtin?'工具':'读取'}申请。请到该助手的权限中心核对范围和到期时间。申请期间不会自动授权。</p>
        ${pairs([['申请编号',grant.id],['到期时间',when(expiresAt)]])}${details}`)
    })
  })
}
