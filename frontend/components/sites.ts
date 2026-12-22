import {action,isRecord,type Data} from './protocol.js'
import {magpieName} from '../../shared/magpie.js'
import {magpieCard,wireMagpieCards} from './magpie.js'
import {btn,e,label,pairs,pre} from './view.js'
import {continuityFields,continuitySummary,readContinuity,updateContinuity} from './continuity.js'
import {retrySummary} from './retry-settings.js'

type Dialog=(title:string,fields:string,caption?:string,handler?:(fields:Record<string,string>)=>Promise<void>)=>void
const ms=(duration:unknown)=>typeof duration==='number'?duration/1000+' 秒':'—'
const limit=(count:unknown,max:unknown)=>String(count??'—')+(max==null?' · 未设限':' / '+max)
const reasons:Record<string,string>={requests:'请求次数',tokens:'Token 用量'}

export function usageView(value:unknown){
 if(!isRecord(value))return ''
 if(value.unavailable)return '<p>暂时无法读取本站窗口。请检查调度配置和用量记录。</p>'
 const filled=Array.isArray(value.reasons)?value.reasons.map(x=>reasons[String(x)]??'窗口').join('、'):''
 const when=typeof value.nextAt==='number'?new Date(value.nextAt).toLocaleString('zh-CN',{hour12:false}):''
 return '<h3>本站滚动用量</h3>'+pairs([
  ['请求 · 最近 '+ms(value.requestWindowMs),limit(value.requests,value.requestLimit)],
  ['Token · 最近 '+ms(value.tokenWindowMs),limit(value.tokens,value.tokenLimit)],
  ['站点上报 / 本机估算',String(value.reported??'—')+' / '+String(value.estimated??'—')],
  ['缓存已含在上报内',value.cached],
  ['未知 / 等待回报',String(value.unknown??'—')+' 次 / '+String(value.pending??'—')+' 次']
 ])+(filled?`<p class="alert">${e(filled)}已满。${when?'预计 '+e(when)+' 后重新检查。':''}</p>`:'')+
 '<p>统计同一数据目录内的所有入口。估算只包含输入，收到实际用量后更新。未设限的项目展示最近一分钟。</p>'
}

function numeric(name:string,title:string,value:unknown,min=0,seconds=false){
 return `<label>${e(title)}<input type="number" name="${name}" min="${min}" step="${seconds?'0.001':'1'}" ${seconds?'max="86400"':''} value="${e(value??'')}" placeholder="留空沿用默认"></label>`
}
export function readPolicy(fields:Record<string,string>,allowEmpty=false){
 if(fields.reset==='yes')return null
 const num=(name:string,min=0)=>{
  const raw=fields[name]?.trim()
  if(!raw)return
  const n=Number(raw)
  if(!Number.isSafeInteger(n)||n<min)throw Error('并发、预留和用量上限请填写有效整数')
  return n
 }
 const concurrency=num('concurrency'),main=num('main'),other=num('other')
 const rule=(name:string)=>{
  const limit=num(name,1),raw=fields[name+'Seconds']?.trim()
  if(!raw&&limit===undefined)return
  const windowMs=Math.round(Number(raw)*1000)
  if(limit===undefined||!Number.isSafeInteger(windowMs)||windowMs<1||windowMs>86400000)
   throw Error('用量上限和时间窗口需要一起填写，最长 86400 秒')
  return {limit,windowMs}
 }
 if((main===undefined)!==(other===undefined))throw Error('请同时填写主端和其他占用，无占用填 0')
 const models=[...new Set((fields.models??'').split(/[,，\s]+/).filter(Boolean))]
 if(models.length>100||models.some(v=>!/^([A-Za-z0-9][A-Za-z0-9.:/_-]{0,95})$/.test(v)||/^sk-/i.test(v)))
  throw Error('最多允许 100 个模型名称，请检查格式，不要填写密钥')
 const continuity=readContinuity(fields)
 const request_mib=num('request_mib',1)
 if(request_mib!==undefined&&request_mib>32)throw Error('单次请求上限可设置为 1 至 32 MiB')
 const policy={concurrency,...(request_mib?{request_mib}:{}),...(fields.effort_policy==='strict'?{effort_policy:'strict'}:fields.strict_effort==='yes'?{strict_effort:true}:{}),...(fields.paused==='yes'?{paused:true}:{}),...(models.length?{models}:{}),
  ...(continuity?{continuity}:{}),reserved:main===undefined?undefined:{main,other},requests:rule('requests'),tokens:rule('tokens')}
 if(Object.values(policy).every(x=>x===undefined)){
  if(allowEmpty)return null
  throw Error('请填写要调整的设置，或选择恢复原配置')
 }
 return policy
}

function accessSummary(row:Data){
 const parts=[row.endpoint_scope==='loopback'?'本机回环':'公开 HTTPS']
 if(row.upstream_gateway)parts.push(row.strict_destination?'聚合网关 · 严格去向提醒':'聚合网关（灵活路由）')
 else if(row.strict_destination)parts.push('严格去向提醒')
 if(row.auth_mode==='none')parts.push('无独立凭据')
 return parts.join(' · ')
}

function accessFields(name:'url'|'baseURL',row:Data={}){
 const local=row.endpoint_scope==='loopback'
 return `<button type="button" data-magpie>填入 Magpie 默认地址</button>
  <label>接入类型<select name="endpoint_scope">
   <option value="public">公开 HTTPS 站点</option>
   <option value="loopback" ${local?'selected':''}>本机回环网关（Magpie / LiteLLM / Ollama）</option>
  </select></label>
  <label>API 基础地址<input type="url" name="${name}" required maxlength="1024" value="${e(row.baseURL??'')}" spellcheck="false"></label>
  <fieldset data-local-gateway ${local?'':'hidden disabled'}><legend>本机回环服务</legend>
   <small>仅限 http://127.0.0.1:端口 或 http://[::1]:端口，附上 /v1 等基础路径。登记不发起请求。</small>
   <label class="ack"><input type="checkbox" name="magpie_autostart" value="yes" ${isRecord(row.magpie)&&row.magpie.enabled?'checked':''}>随 Relay 启动 Magpie</label>
   <small>保存后立即检查。仅启动已安装的 Magpie 网关，不改系统启动项。</small>
   <label class="ack"><input type="radio" name="auth_mode" value="none" ${row.auth_mode!=='vault'?'checked':''}>本机无需独立密钥，发送占位 Bearer</label>
   <label class="ack"><input type="radio" name="auth_mode" value="vault" ${row.auth_mode==='vault'?'checked':''}>使用本机 DPAPI 密钥（如 Gateway Key）</label>
   <label class="ack"><input type="checkbox" name="confirmed_local" value="yes" required>我确认该地址为本机回环服务</label>
  </fieldset>
  <label class="ack"><input type="checkbox" name="upstream_gateway" value="yes" ${row.upstream_gateway?'checked':''}>上游为聚合网关，账号轮换和故障转移交给网关</label>
  <small>聚合网关默认安全补试 1 次，按模型隔离冷却。可在站点限额中调整重试次数。</small>
  <label class="ack"><input type="checkbox" name="strict_destination" value="yes" ${row.strict_destination?'checked':''}>严格单站去向提醒，提交副本前核对固定路由</label>
  <small>严格模式禁止 Relay 自动切站。Relay 无法验证网关内部路由，需要你在上游设置固定分组。</small>`
}

function wireAccessFields(name:'url'|'baseURL'){
 const form=globalThis.document?.querySelector<HTMLFormElement>('#form')
 if(!form)return
 const scope=form.querySelector<HTMLSelectElement>('[name=endpoint_scope]')!
 const local=form.querySelector<HTMLFieldSetElement>('[data-local-gateway]')!
 const address=form.querySelector<HTMLInputElement>('[name='+name+']')!
 const provider=form.querySelector<HTMLInputElement>('[name=provider]')
 const magpie=form.querySelector<HTMLInputElement>('[name=magpie_autostart]')!
 let manual=false
 magpie.onchange=()=>{manual=true}
 if(provider)provider.oninput=()=>{if(!manual)magpie.checked=magpieName(provider.value.trim())}
 const clear=()=>{form.querySelector<HTMLInputElement>('[name=confirmed_local]')!.checked=false}
 const update=(changed:boolean)=>{
  const active=scope.value==='loopback'
  local.hidden=local.disabled=!active
  address.placeholder=active?'http://127.0.0.1:3425/v1':'https://api.example.org/v1'
  if(changed){
   clear()
   form.querySelector<HTMLInputElement>('[name=upstream_gateway]')!.checked=active
   if(active)form.querySelector<HTMLInputElement>('[name=auth_mode][value=none]')!.checked=true
  }
 }
 address.oninput=()=>{
  clear()
  if(!manual)magpie.checked=!!provider&&magpieName(provider.value.trim())
 }
 scope.onchange=()=>update(true)
 form.querySelector<HTMLButtonElement>('[data-magpie]')!.onclick=()=>{
  if(scope.value!=='loopback'){scope.value='loopback';update(true)}
  if(provider&&!provider.value.trim())provider.value='magpie'
  address.value='http://127.0.0.1:3425/v1'
  magpie.checked=true
  manual=false
  clear()
  address.focus()
 }
 update(false)
}
function accessValues(fields:Record<string,string>,baseURL:string,provider:string,known=false){
 const local=fields.endpoint_scope==='loopback'
 if(local&&fields.confirmed_local!=='yes')throw Error('请确认该地址为本机回环服务')
 if(local&&!/^http:\/\/(?:127\.0\.0\.1|\[::1\]):\d{1,5}(?:\/|$)/.test(baseURL))
  throw Error('请填写带端口的 HTTP 回环地址，仅限 127.0.0.1 或 [::1]')
 if(!local&&new URL(baseURL).protocol!=='https:')throw Error('公开站点需要 HTTPS，如为本机网关请切换接入类型')
 return {endpoint_scope:local?'loopback':'public',auth_mode:local?fields.auth_mode:'vault',
  upstream_gateway:fields.upstream_gateway==='yes',strict_destination:fields.strict_destination==='yes',
  ...(local?{confirmed_local:true}:{}),
  ...(local&&(known||magpieName(provider)||fields.magpie_autostart==='yes')?{magpie_autostart:fields.magpie_autostart==='yes'}:{})}
}

export async function sitesDialog(dialog:Dialog,provider?:string,refresh?:()=>void){
 const {sites,hash,commands,registry_hash}=await action('local_sites',{op:'list'})
 if(!Array.isArray(sites)||typeof hash!=='string')throw Error('请重新读取站点设置')
 if(!provider){
  dialog('站点与限额',`<div class="row">${btn('siteNew','登记新站点')}</div><p>登记和调整均在本机完成。限额影响共用该数据目录的助手。</p>`+
   sites.map(s=>`<section class="scopeCard"><div class="row"><strong>${e(label(s.provider))}</strong>
    ${btn('siteEdit','查看与调整',s.provider)}</div><p>${e(s.site)} · ${e(s.model)}</p>
    ${magpieCard(s)}
    <p>${e(accessSummary(s))}</p><p>本机凭据 · ${s.auth_mode==='none'?'本地占位（无需 SetKey）':s.credential_available==null?'需在 Windows 检查':s.credential_available?'已配置':'未配置'}</p>
    <div class="wrap">${btn('siteCatalog','测试目录连通',s.provider)}
     ${s.backend==='codex'&&!s.policy?.paused?btn('siteClient','客户端配置',s.provider):''}
     ${s.baseURL?btn('siteModify','编辑站点',s.provider)+btn('siteRemove','注销',s.provider,'danger'):''}</div>
    ${s.policy?.paused?'<p class="alert">已暂停新请求</p>':''}
    ${s.policy?.models?.length?`<p>允许模型 · ${e(s.policy.models.join('、'))}</p>`:''}
    ${pairs([['自动重试',retrySummary(s.effective_continuity)],['自动压缩',continuitySummary(s.effective_continuity)],['可用名额 / 插件上限',s.available+' / '+s.budget.limit],['并发池',s.pool==='shared'?'其他站点共享':'本站独立'],
      ['请求 / Token',s.rolling?.requests==null?'暂无数据':s.rolling.requests+' / '+s.rolling.tokens]])}</section>`).join(''))
  wireMagpieCards(registry_hash)
  return
 }
 const row=sites.find(s=>s.provider===provider)
 if(!row)throw Error('站点列表已变化')
 const p=row.policy??{},b=row.budget
 const inputs=['requests','tokens'].map((k,i)=>numeric(k,i?'Token 上限':'请求次数上限',p[k]?.limit,1)+
   numeric(k+'Seconds','滚动窗口（秒）',p[k]?.windowMs?p[k].windowMs/1000:'',0.001,true)).join('')
 dialog(label(provider)+' · 站点限额',`<p>${e(row.site)} · ${e(row.model)}</p>
  ${registrationGuide({...row,commands})}
  <label class="ack"><input type="checkbox" name="paused" value="yes" ${p.paused?'checked':''}><span>暂停本站的新请求和任务输入</span></label>
  <small>已发送的内容无法撤回。保留排队任务和已保存的成果，恢复后仍需核对中断的操作。</small>
  <label>本站允许的模型<textarea name="models" rows="2" placeholder="每行一个，留空不另作限制" spellcheck="false">${e(p.models?.join('\n')??'')}</textarea></label>
  <small>可用逗号或换行分隔。模型名称须精确匹配，超出范围时不会自动改用其他模型。</small>
  <p>当前并发上限 ${e(b.ceiling)}，已预留 ${e(b.external)}，插件最多 ${e(b.limit)} 席。尚可分配 ${e(row.available)} 席。</p>
  <div class="grid">${numeric('concurrency','站点并发上限',p.concurrency)}
   ${numeric('main','预留给主端',p.reserved?.main)}${numeric('other','其他未统计的占用',p.reserved?.other)}</div>
  <p>预留两项都留空时沿用原设置。手填时只计入尚未由插件统计的占用。新站点默认各有 2 席，填写并发上限后按本站单独计数。全局资源和原有插件上限仍生效。</p>
  <details><summary>网关兼容与请求大小</summary>
  <label>单次请求上限（MiB）<input name="request_mib" type="number" min="1" max="32" step="1" value="${e(p.request_mib??'')}" placeholder="默认 8，可设 1 至 32"></label>
  <label class="ack"><input name="effort_policy" type="checkbox" value="strict" ${p.effort_policy==='strict'?'checked':''}>严格核对推理档位，冲突时停止交付</label>
  ${p.strict_effort&&!p.effort_policy?'<input type="hidden" name="strict_effort" value="yes"><small>旧设置沿用交互提醒和 SDK 严格核对。</small>':''}
  <small>交互任务默认提醒并继续。严格模式阻止已知不匹配的请求，站点未报告时显示未知。</small></details>
  <div class="grid">${inputs}</div>
  <p>次数和 Token 可以分开设限。留空表示该项不设窗口上限。达到上限后等待窗口释放。</p>
  <p>当前自动压缩 · ${e(continuitySummary(row.effective_continuity))}</p>
  ${continuityFields('site',row.continuity_defaults,p.continuity)}
  ${row.policy?'<label class="ack"><input type="checkbox" name="reset" value="yes">移除本站独立设置并恢复原配置</label>':''}
  ${usageView(row.rolling)}`,'保存本站设置',async fields=>{
   const operation_id=crypto.randomUUID()
   const policy=readPolicy(fields,!!row.policy&&Object.keys(row.policy).every(key=>['paused','models','continuity','request_mib','strict_effort','effort_policy'].includes(key)))
   const result:Data=await action('local_sites',{op:'save',provider,expected_hash:hash,operation_id,policy})
   if(!result.ok||result.operation_id!==operation_id||result.provider!==provider||typeof result.hash!=='string')
    throw Error('未收到匹配的保存回执，请重新读取')
   refresh?.()
   await sitesDialog(dialog,undefined,refresh)
  })
 const form=globalThis.document?.querySelector<HTMLFormElement>('#form')
 if(form)updateContinuity(form,row.continuity_defaults)
}

function registrationGuide(site:Data){
 const commands=site.commands
 if(!isRecord(commands)||typeof commands.setKey!=='string'||typeof commands.client!=='string'||
   typeof site.credential_name!=='string'||!/^[A-Z][A-Z0-9_]{2,63}$/.test(site.credential_name))
   return '<p>无法确认本地命令，请刷新工作台后重试。</p>'
 return pairs([['接入类型',accessSummary(site)],['基础地址',site.baseURL??site.site],['启动时核对模型',site.manual_model?'直接使用确认的模型':'查询站点目录']])+
  (site.auth_mode==='none'?'<p>本地占位，发送固定 Bearer，无需配置本机密钥。</p>':'<details><summary>在本机设置凭据 · SetKey</summary><p>在 PowerShell 7 中运行下方命令。只在本机安全提示中输入本站专用凭据。</p>'+
  pre(commands.setKey+site.credential_name)+'</details>')+
  (typeof site.provider==='string'&&typeof site.model==='string'&&/^[a-z][a-z0-9_-]+$/.test(site.provider)&&/^[a-z0-9][a-z0-9.:/_-]+$/i.test(site.model)?
   '<details><summary>受限客户端授权预览命令</summary><p>在 PowerShell 7 中运行。仅预览公开文字派单范围，需另行确认授权。</p>'+
    pre(commands.client+" prepare api --mode live --access dispatch --provider '"+site.provider+"' --model '"+site.model+"'")+'</details>':'')
}

export async function registerDialog(dialog:Dialog,refresh:()=>Promise<void>){
 const {registry_hash}=await action('local_sites',{op:'list'})
 if(typeof registry_hash!=='string')throw Error('当前工作台版本不支持登记，请打开新版')
 dialog('登记新站点',`<p>需要支持 OpenAI /v1/responses 流式接口。登记只保存在本机，不连接站点，不切换已有任务。</p>
  <label>站点编号<input name="provider" required maxlength="31" placeholder="如 lab-work" spellcheck="false"></label>
  <small>2 至 31 位，首位为小写字母，可用数字、下划线和短横线。编号与地址绑定。</small>
  ${accessFields('baseURL')}
  <label>默认模型<input name="model" required maxlength="96" placeholder="填写站点支持的模型名称" spellcheck="false"></label>
  <label class="ack"><input type="checkbox" name="manual_model" value="yes">站点没有模型目录，启动时直接使用我确认的模型</label>
  <label class="ack"><input type="checkbox" name="continuity_enabled" value="on">为本站开启 Relay 自动压缩</label>
  <small>新站点默认关闭。登记后可逐项设置触发条件。手动 Compact 和 Codex 原生自动压缩独立生效。</small>
  <p>此处只登记站点资料。请勿填写密钥、账号或带签名的网址。只有你核对并启动的交互任务才会发送任务内容。</p>`,
  '保存到本机',async fields=>{
   const provider=fields.provider.trim(),baseURL=fields.baseURL.trim(),model=fields.model.trim()
   if(!/^[a-z][a-z0-9_-]{1,30}$/.test(provider))throw Error('站点编号格式有误，请核对长度与首字母')
   if(!/^[A-Za-z0-9][A-Za-z0-9.:/_-]{0,95}$/.test(model))throw Error('模型名称格式有误')
   const operation_id=crypto.randomUUID()
   const result=await action('local_sites',{op:'register',operation_id,expected_hash:registry_hash,
    provider,baseURL,model,...accessValues(fields,baseURL,provider),manual_model:fields.manual_model==='yes',
    ...(fields.continuity_enabled==='on'?{continuity:{enabled:true}}:{})})
   if(!result.ok||result.operation_id!==operation_id||result.provider!==provider||result.model!==model||
      !new RegExp('^WORKER_'+provider.toUpperCase().replaceAll('-','_')+'_KEY(?:_[A-F0-9]{16})?$').test(String(result.credential_name)))
    throw Error('未收到匹配的登记回执，请重新核对站点列表')
   await refresh()
   dialog('已登记 · '+provider,`<p>尚未连接站点。默认模型为 ${e(model)}，新建任务时可手动选择本站。</p>
    ${magpieCard(result)}${registrationGuide(result).replace('<details>','<details open>')}
    <div class="wrap">${btn('siteCatalog','测试目录连通',provider)}${btn('siteEdit','设置站点限额',provider)}${btn('siteLimits','返回站点列表')}</div>`)
   wireMagpieCards(result.registry_hash,true)
  })
 wireAccessFields('baseURL')
}

async function selectedSite(provider:string){
 const {sites,registry_hash}=await action('local_sites',{op:'list'})
 const row=Array.isArray(sites)&&sites.find(s=>s.provider===provider)
 if(!row||typeof registry_hash!=='string')throw Error('站点已发生变化，请刷新')
 return {row,registry_hash}
}
export async function editSiteDialog(dialog:Dialog,id:string,remove:boolean,refresh:()=>Promise<void>){
 const {row,registry_hash}=await selectedSite(id)
 if(!row.baseURL)throw Error('仅可编辑工作台登记的站点')
 const submit=async(fields:Data)=>{
  const operation_id=crypto.randomUUID()
  const r=await action('local_sites',{op:remove?'remove':'edit',provider:id,operation_id,expected_hash:registry_hash,...fields})
  if(r.provider!==id||r.operation_id!==operation_id)throw Error('未确认操作结果，请刷新')
  await refresh()
  if(remove)await sitesDialog(dialog)
  else {
   dialog('已更新 · '+id,`<p>请核对模型和认证方式。${r.auth_mode==='none'?'':'更换地址后需设置该地址专用的凭据。'}</p>${magpieCard(r)}${registrationGuide(r)}${btn('siteLimits','返回站点列表')}`)
   wireMagpieCards(r.registry_hash,true)
  }
 }
 if(remove)return dialog('注销自定义站点',`<p>从站点列表移除 ${e(id)} · ${e(row.site)}。保留历史任务、限额和本机凭据。有未完成任务时无法注销。</p>`,'确认注销',()=>submit({}))
 dialog('编辑站点 · '+id,`${accessFields('url',row)}
  <label>默认模型<input required name="model" maxlength="96" value="${e(row.model)}"></label>
  <label class="ack"><input type="checkbox" name="manual" ${row.manual_model?'checked':''}>跳过目录查询，使用确认的模型</label>
  <p>有任务绑定时不能修改。更换地址不会沿用原站凭据。旧授权需按实际绑定重新核对。</p>`,
  '保存到本机',f=>submit({baseURL:f.url.trim(),model:f.model.trim(),manual_model:!!f.manual,...accessValues(f,f.url.trim(),id,!!row.magpie)}))
 wireAccessFields('url')
}
export async function siteCatalog(dialog:Dialog,id:string){
 const {row,registry_hash}=await selectedSite(id)
 dialog('测试目录连通',`<p>向 ${e(row.site)} 请求可用模型目录，${row.auth_mode==='none'?'使用本地占位 Bearer':'使用本机已配置的本站凭据'}。不发送任务和文件，不发起模型生成。</p>`,'查询目录',async()=>{
  const result=await action('local_site_catalog',{provider:id,confirmed:true,expected_hash:registry_hash})
  if(result.id===id&&result.ok===false&&typeof result.error==='string')
   throw Error(result.error+(row.endpoint_scope==='loopback'?'。请核对本机网关进程、端口和 /v1/models 支持。':''))
  if(result.id!==id||!Array.isArray(result.models))throw Error('未取得模型目录，若站点不支持，可在编辑站点时选择直接使用已确认模型')
  dialog('目录连通 · '+id,`<p>耗时 ${e(result.latency_ms)} 毫秒。目录可用仍需支持 /v1/responses 流式接口，仅提供 Chat Completions 无法运行交互任务。</p>${pre(result.models.map(m=>m.id).join('\n'))}${btn('siteLimits','返回站点列表')}`)
 })
}
