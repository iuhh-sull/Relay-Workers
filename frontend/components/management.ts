import {projectDialog} from './project-config.js'
import {ceilingSummary} from './ceiling.js'
import {noteAvailability,noteGrant,noteRegistration} from './extension-notes.js'
import {findBuiltin,runTool,toolChoices,toolControls,toolHistory} from './local-tools.js'
import {action,isRecord,type Data,type Detail} from './protocol.js'
import {values} from './actions.js'
import {blank,btn,date,e,label,pairs,pre,structured} from './view.js'

type Submit=(fields:Record<string,string>)=>Promise<void>|void
type Dialog=(title:string,html:string,button?:string,submit?:Submit)=>void
export const centers:Record<string,string>={config:'配置中心',permissions:'权限中心',extensions:'扩展管理'}
const layers:Record<string,string>={template:'模板',local:'本机',project:'项目',assistant:'助手'}
const kinds:Record<string,string>={mcp:'MCP',skill:'Skill',plugin:'插件',rules:'规则',hook:'Hook'}
const cliLabels:Record<string,string>={
  model_context_window:'上下文窗口 Token 数',model_verbosity:'回答详细程度',tool_output_token_limit:'工具输出 Token 上限',
  model_reasoning_summary:'推理摘要',hide_agent_reasoning:'隐藏推理事件'
}
const cliChoices:Record<string,Record<string,string>>={
  model_verbosity:{low:'简短',medium:'适中',high:'详细'},
  model_reasoning_summary:{auto:'自动',concise:'简短',detailed:'详细',none:'关闭'},
  hide_agent_reasoning:{true:'是',false:'否'}
}
const cliFields=()=>Object.entries(cliLabels).map(([k,title])=>{
  const field=cliChoices[k]?`<select name="${k}"><option value="">保持原值</option>${options(cliChoices[k])}</select>`:
    `<input name="${k}" type="number" ${k==='model_context_window'?'min="1024" max="100000000"':'min="1" max="10000000"'} placeholder="留空则保持原值">`
  return `<label>${title}${field}</label>`
}).join('')
export function cliFormValues(v:Record<string,string>){
  const out:Data={}
  for(const k of Object.keys(cliLabels)){
    if(!v[k])continue
    out[k]=k==='hide_agent_reasoning'?v[k]==='true':cliChoices[k]?v[k]:Number(v[k])
  }
  return out
}
const kindsList=Object.values(kinds).join('、')
const entries=(items:unknown):Data[]=>Array.isArray(items)?items.filter(isRecord):[]
const asData=(data:unknown)=>isRecord(data)?data:{}
const json=(v:unknown)=>JSON.stringify(v,null,2)
const text=(v:unknown)=>typeof v==='object'?json(v):String(v??'—')
const dateTime=(value:unknown)=>new Date(Number(value)).toLocaleString('zh-CN',{hour12:false})
const identity=(assistant:string)=>assistant==='default'?'默认助手':assistant
const options=(list:Record<string,string>)=>Object.entries(list).map(([v,name])=>`<option value="${e(v)}">${e(name)}</option>`).join('')
const editor=(title:string,v:unknown={})=>`<label>${e(title)}<textarea class="code" name="json" maxlength="60000" required rows="6">${e(json(v))}</textarea></label>`
const version=(data:Data)=>{if(!Number.isSafeInteger(data.version))throw Error('缺少管理版本，请刷新');return Number(data.version)}
const layer=(v:unknown)=>layers[String(v)]??String(v??'—')
const sourceInfo=(v:Data)=>entries(v.conflicts).map(x=>`<p class="alert">${e(x.key)} · ${e(layer(x.to))} 覆盖 ${e(layer(x.from))}</p>`).join('')
const changeInfo=(v:Data)=>entries(v.changes).map(x=>`<section class="entry"><strong>${e(x.key)}</strong><div class="diff"><div class="minus">${e(text(x.before))}</div><div class="add">${e(text(x.after))}</div></div><small>${e(x.effect)}</small></section>`).join('')||blank('合并后的值没有变化')
const describeScope=(item:Data)=>{
  const s=asData(item.scope)
  return pairs([['项目',s.project],['渠道',s.provider],['来源',s.source],['工具',s.tool],['操作',s.operation],['资源',s.resource],['用途',s.purpose],['清单摘要',s.digest],['到期时间',dateTime(item.expiresAt)]])
}
export function assistantsView(data:Data){
  return `<div class="row"><h1>独立助手</h1>${btn('createAssistant','＋ 创建助手','','primary')}</div>
    <p>为不同任务保留独立配置。开始对话前可核对渠道、模型和访问范围。</p>
    <div class="recent">${entries(data.assistants).map(a=>{
      const id=String(a.assistant_id)
      return `<section class="entry"><div class="row"><h2 data-user-content>${e(identity(id))}</h2><small>版本 ${e(a.version)}</small></div>
        <p>${e(a.model||'渠道默认模型')} · ${e(a.effort||'默认档位')}</p><p>${a.at?'更新于 '+e(date(Number(a.at))):'跟随渠道默认设置'}</p>
        <small>${e(ceilingSummary(a.ceiling))}</small>
        <div class="wrap">${btn('chatWith','开始对话',id,'primary')}${btn('instructionProfile','技能与 AGENTS.md',id)}${btn('byAssistant','查看会话',id)}</div>
        <details class="assistantMore"><summary aria-label="${e('更多管理 · '+identity(id))}">更多管理</summary><div class="wrap">${btn('ceiling','权限上限',id)}${btn('retention','本地记忆',id)}
        ${Object.entries(centers).map(([key,name])=>btn('manage',name,key+'/'+id)).join('')}</div></details></section>`
    }).join('')}</div>`
}
export function managementPanel(name:string,assistant:string,data:Data,task?:Detail){
  const header=`<p>${e(identity(assistant))} · ${e(centers[name])} · 版本 ${e(data.version)}</p>`
  if(name==='config'){
    const sources=asData(data.sources), values=asData(data.values), runtime=asData(data.runtime)
    return header+`<div class="wrap">${btn('configure','调整配置','','primary')}${btn('projectConfig','项目配置')}${btn('catalog','配置目录')}${btn('history','版本历史')}${btn('copyConfig','复制配置')}${btn('importConfig','导入')}${btn('exportConfig','导出')}</div>
      ${data.legacy_project?'<p class="alert">旧项目配置尚未绑定编号，已停用。可在项目配置中核对后重新保存。</p>':''}
      <h3>新任务默认值</h3>${pairs([['模型',runtime.model??'跟随渠道'],['推理档位',runtime.model_reasoning_effort??'跟随渠道']])}
      <details><summary>Codex CLI 专属配置</summary>
      ${pairs(Object.entries(cliLabels).map(([k,title])=>[title,cliChoices[k]?.[String(runtime[k])]??runtime[k]??'跟随客户端']))}</details>
      <p>${e(data.reason??'新任务读取以上设置。已有任务保留启动配置，CLI 专属项不传入 SDK。')}</p>${sourceInfo(data)}
      <h3>配置来源</h3>${Object.keys(sources).map(key=>`<div class="field"><small>${e(key)} · ${e(layer(sources[key]))}</small>${pre(text(values[key]??'已显式清除'))}</div>`).join('')||blank('尚未覆盖默认配置')}`
  }
  if(name==='permissions')return header+btn('ceiling','助手权限上限',assistant)+`<p>按精确范围和期限授权。批准前请核对申请来源与资源。</p>${btn('requestGrant','发起权限申请')}
    ${entries(data.items).map(item=>{
      const id=String(item.id),expired=Number(item.expiresAt)<=Date.now()
      const state=item.status==='revoked'?'已撤销':expired?'已过期':item.status==='pending'?'待确认':item.effective?'生效中':'未生效'
      return `<section class="entry"><div class="row"><strong>${e(asData(item.scope).tool)}</strong><b>${state}</b></div>${describeScope(item)}
        <div class="wrap">${state==='待确认'?btn('approve','核对并批准',id,'primary'):''}${state==='生效中'?btn('narrow','缩短期限',id):''}
        ${item.status!=='revoked'&&!expired?btn('revoke',item.status==='pending'?'拒绝申请':'撤销授权',id,'danger'):''}</div></section>`
    }).join('')||blank('暂无申请或授权')}`
  return header+`<p>${kindsList} · 登记清单不会下载或执行扩展。启用状态与实际装配分开显示。</p>
    <div class="wrap">${btn('configure','登记项目说明','markdown','primary')}${btn('stage','高级清单 · JSON')}${btn('manage','权限中心','permissions/'+assistant)}${btn('components','组件与版本')}</div>
    <small>项目说明需在新任务中指定项目副本编号。普通工作台附件不会自动加载说明。</small>
    ${toolChoices(data,task)}
    ${entries(data.items).map(item=>{
      const m=asData(item.manifest),id=String(m.id),b=findBuiltin(data,id)
      return `<section class="entry"><div class="row"><strong>${e(id)} · ${e(m.version)}</strong><b>${e(kinds[String(m.kind)])}</b></div>
        <p>${e(m.description)}</p>${pairs([['登记状态',item.enabled?'已启用':'已停用'],['运行时',item.loaded?'已装配':'未装配'],['来源',m.source],
          ...(item.skillType?[['Skill 类型',item.skillType] as [string,unknown]]:[])])}
        ${b?toolControls(b,item,task):noteAvailability(item)}<details><summary>清单和权限</summary>${structured(m)}<h3>清单摘要</h3>${pre(item.digest)}</details>
        <div class="wrap">${item.enabled?btn('disableExt','停用',id):btn('enableExt','核对并启用',id)}${btn('rollbackExt','版本与回滚',id)}</div></section>`
    }).join('')||blank('还没有登记扩展')}`
}
export async function manageAction(op:string,arg:string,name:string,assistant_id:string,data:Data,
  dialog:Dialog,refresh:()=>void,task?:Detail,checkTask:()=>void=()=>{}){
  const route='local_'+name
  const read=(op:string,params:Data={})=>action(route,{...params,assistant_id,op})
  const write=async(op:string,params:Data={})=>{
    const result=await read(op,{...params,operationId:crypto.randomUUID(),expectedVersion:version(data)})
    if(result.assistant_id!==assistant_id||version(result)!==version(data)+1)throw Error('回执版本不符，请手动刷新')
    refresh()
    dialog('已保存',`<p>${e(identity(assistant_id))} · ${e(centers[name])}已更新至版本 ${e(result.version)}。</p><details><summary>查看回执</summary>${structured(result)}</details>`)
  }
  const valid=(v:Data)=>{if(version(v)!==version(data))throw Error('版本已变化，请先刷新')}
  const title=(s:string)=>s+' · '+identity(assistant_id)
  const item=entries(data.items).find(x=>x.id===arg||asData(x.manifest).id===arg)
  if(name==='config')switch(op){
    case 'projectConfig':return projectDialog({assistant_id,version:version(data),dialog,refresh,
      cliFields:cliFields(),cliValues:cliFormValues,changes:changeInfo,conflicts:sourceInfo},arg)
    case 'configure':{
      dialog(title('调整配置'),`<label>配置层<select name="layer">${options({assistant:'助手',local:'本机',template:'模板'})}</select></label>
        <div class="grid"><label>模型<input name="model" maxlength="96" placeholder="留空则保持原值"></label>
        <label>推理档位<select name="effort"><option value="">保持原值</option>${['none','minimal','low','medium','high','xhigh','max','ultra','persistent'].map(x=>`<option>${x}</option>`).join('')}</select></label></div>
        <details><summary>Codex CLI 专属配置</summary><div class="grid">${cliFields()}</div></details>
        <details><summary>更多配置项与继承</summary>${editor('配置项 · JSON 对象')}<label>恢复继承的字段，以逗号分隔<input name="unset"></label></details>
        <p>按模板、本机、项目、助手的顺序覆盖。当前任务使用启动时的配置。</p>`,'预览差异',async v=>{
        const config=values(v.json)
        Object.assign(config,cliFormValues(v))
        if(v.model.trim())config.model=v.model.trim()
        if(v.effort)config.model_reasoning_effort=v.effort
        const fields={layer:v.layer,values:config,unset:v.unset.split(/[,，\s]+/).filter(Boolean)}
        if(!Object.keys(config).length&&!fields.unset.length)throw Error('请先填写调整项')
        const result=await read('preview',fields)
        valid(result)
        dialog(title('核对配置差异'),`<p>调整层级 · ${e(layer(v.layer))}</p>${changeInfo(result)}${sourceInfo(result)}${pre(result.reason)}
          <details><summary>查看本次输入</summary>${pre(json(fields))}</details>`,'保存新版本',()=>write('set',fields))
      })
      return
    }
    case 'catalog':{
      const result=await read('catalog'),items=entries(result.items)
      dialog('配置目录 · '+items.length+' 项',`<label>搜索名称、类型或说明<input type="search" id="lookup"></label>
        <small>Codex CLI ${e(result.cliVersion)} · ${e(result.source)}</small><div id="catalogRows"></div>`)
      const lookup=document.getElementById('lookup') as HTMLInputElement
      const show=()=>{
        const q=lookup.value.toLowerCase().trim()
        document.getElementById('catalogRows')!.innerHTML=items.filter(v=>[v.name,v.type,v.description].join(' ').toLowerCase().includes(q)).map(v=>
          `<details class="entry"><summary>${e(v.name)} · ${e(v.type)}</summary><p>${e(v.description)}</p>
          ${pairs([['风险',v.risk],['生效时间',v.restart],['默认值',text(v.cliDefault)],['工作台默认',text(v.relayDefault)],['继承',v.inheritance],['运行时',v.runtime]])}
          ${structured(v.channels)}${pre(v.evidence)}<details><summary>可选值与约束</summary>${structured(v.legal)}</details></details>`).join('')||blank('没有匹配的配置项')
      }
      lookup.oninput=show;show();lookup.focus()
      return
    }
    case 'history':{
      const result=await read('history')
      dialog(title('版本历史'),entries(result.history).map(v=>`<div class="row entry"><strong>版本 ${e(v.version)} · ${e(date(Number(v.at)))}</strong>
        ${btn('configDiff','查看差异',String(v.version))}${v.version!==data.version?btn('rollback','回滚',String(v.version)):''}</div>`).join('')||blank('暂无历史版本'))
      return
    }
    case 'configDiff':return dialog(title('版本 '+arg+' 与前一版本'),changeInfo(await read('diff',{version:Number(arg)})))
    case 'rollback':{
      const target=Number(arg),result=await read('diff',{version:target,fromVersion:version(data)})
      dialog(title('回滚到版本 '+arg),'<p>恢复该版本的助手、模板和本机配置，项目配置保持不变。</p>'+changeInfo(result),'确认回滚',()=>write('rollback',{version:target}))
      return
    }
    case 'exportConfig':{
      const result=await read('export')
      dialog(title('导出可移植配置'),`<p>以下内容仅包括可移植字段，复制后可在其他助手导入。</p><textarea class="code" rows="10" readonly>${e(json({cliVersion:result.cliVersion,values:result.values}))}</textarea><p>省略字段 · ${e(entriesAsText(result.omitted)||'无')}</p>`)
      return
    }
    case 'importConfig':return dialog(title('导入配置'),editor('粘贴导出内容',{values:{}}),'核对',v=>{
      const config=values(v.json)
      if(typeof config.cliVersion!=='string'||!isRecord(config.values))throw Error('请粘贴包含 CLI 版本和配置值的导出内容')
      dialog(title('替换助手配置层'),'<p>现有助手层将被以下内容替换。其他层不变。</p>'+pre(json(config)),'确认导入',()=>write('import',{cliVersion:config.cliVersion,values:config.values}))
    })
    case 'copyConfig':{
      const list=entries((await action('assistant_list')).assistants).filter(v=>v.assistant_id!==assistant_id&&v.version)
      if(!list.length)return dialog(title('复制配置'),blank('没有可复制的其他助手配置'))
      dialog(title('复制配置'),`<label>来源助手<select name="from">${list.map(v=>`<option>${e(v.assistant_id)}</option>`).join('')}</select></label>`,'核对',async v=>{
        const source=await action('local_config',{op:'get',assistant_id:v.from})
        dialog(title('替换助手配置层'),'<p>将来源助手的合并值写入本助手层。</p>'+pre(json(source.values)),'确认复制',()=>write('copy',{from:v.from,version:version(source)}))
      })
      return
    }
  }
  if(name==='permissions'){
    if(op==='requestGrant')return dialog(title('申请权限'),`<div class="grid">${Object.entries({project:'项目',provider:'渠道',source:'来源',tool:'工具',operation:'操作',resource:'资源',purpose:'用途',digest:'清单摘要（可选）'}).map(([k,v])=>`<label>${v}<input name="${k}" ${k==='digest'?'':'required'} maxlength="180"></label>`).join('')}</div>
      <label>到期时间<input type="datetime-local" name="expiresAt" required></label><p>仅创建待审批申请。</p>`,'提交申请',v=>{
      const {expiresAt,...scope}=v
      if(!scope.digest)delete scope.digest
      return write('request',{scope,expiresAt:new Date(expiresAt).getTime()})
    })
    if(item&&['approve','revoke','narrow'].includes(op)){
      const caption=op==='approve'?'批准授权':op==='narrow'?'缩短期限':'撤销或拒绝授权'
      return dialog(title(caption),describeScope(item)+(op==='revoke'?'':`<label>缩短有效期${op==='approve'?'（可选）':''}<input type="datetime-local" name="expiresAt" ${op==='narrow'?'required':''}></label>`),'确认'+caption,v=>
        write(op,{id:item.id,scope:item.scope,expiresAt:v.expiresAt?new Date(v.expiresAt).getTime():undefined}))
    }
  }
  if(name==='extensions'){
    const ctx={assistant_id,version:version(data),dialog,refresh}
    if(op==='configure'&&arg==='markdown')return noteRegistration(ctx)
    const builtin=findBuiltin(data,arg)
    if(op==='toolHistory'&&task)return toolHistory(task,dialog)
    if(op==='toolRun'&&builtin&&item&&task)return runTool(builtin,item,task,dialog,checkTask,refresh)
    if(op==='requestGrant'&&item)return noteGrant(ctx,item,builtin,builtin?task:undefined)
    if(op==='builtin'&&builtin){
      const manifest=asData(builtin.manifest)
      const preview=await read('preview',{manifest})
      valid(preview)
      if(preview.digest!==builtin.digest||preview.assistant_id!==assistant_id||preview.next!==manifest.version)
        throw Error('工具版本与预览不一致，请刷新')
      return dialog(title(String(builtin.title)),`<p>${e(manifest.description)}</p>
        ${pairs([['类型',kinds[String(manifest.kind)]],['标识',builtin.id],['来源',manifest.source],['版本',manifest.version],
        ['最大并发',manifest.concurrency],['超时（毫秒）',manifest.timeoutMs],['清单摘要',preview.digest]])}
        <details><summary>新增权限与依赖</summary>${structured(preview.changes)}</details>
        <details><summary>完整清单</summary>${structured(manifest)}</details>
        <p>登记后默认停用。请再核对启用、适用项目和期限。</p>`,'确认登记',()=>write('stage',{manifest}))
    }
    if(op==='rollbackExt'&&item){
      const previous=await read('history',{id:arg})
      valid(previous)
      if(previous.assistant_id!==assistant_id||previous.id!==arg)throw Error('历史与扩展不符')
      const rows=entries(previous.history)
      const ops:Record<string,string>={enable:'启用',disable:'停用',rollback:'回滚',stage:'登记'}
      return dialog(title('扩展版本与回滚'),`<p>${e(arg)} · 仅显示与该扩展有关的记录。${previous.limited?'已限定最近 100 次登记或状态变更。':''}</p>
        ${rows.map(row=>`<section class="entry"><div class="row"><strong>记录 ${e(row.version)} · ${e(ops[String(row.op)])}</strong>
          <small>${e(date(Number(row.at)))}</small></div>${pairs([['版本',asData(row.manifest).version],['来源',asData(row.manifest).source]])}
          <details><summary>此版本清单</summary>${structured(row.manifest)}</details>
          ${row.digest===item.digest?'<small>与当前清单相同</small>':btn('previewRollback','核对回滚',arg+'/'+row.version)}</section>`).join('')||blank('没有可用的历史版本')}`)
    }
    if(op==='previewRollback'){
      const [id,v]=arg.split('/'),target=Number(v)
      const history=await read('history',{id})
      valid(history)
      const row=entries(history.history).find(v=>v.version===target)
      if(history.assistant_id!==assistant_id||history.id!==id||!row||asData(row.manifest).id!==id)throw Error('历史记录不一致')
      const preview=await read('preview',{id,manifest:row.manifest})
      valid(preview)
      if(preview.digest!==row.digest||preview.assistant_id!==assistant_id)throw Error('历史清单与预览不符')
      return dialog(title('核对回滚范围'),`<p>${e(id)} · ${e(preview.previous)} → ${e(preview.next)}。回滚后保持停用，需重新核对。</p>
        <h3>相对当前的新增权限与依赖</h3>${structured(preview.changes)}
        <details><summary>将恢复的清单</summary>${structured(row.manifest)}</details>`,'确认回滚',
        ()=>write('rollback',{id,version:target,manifest:row.manifest}))
    }
    if(op==='stage')return dialog(title('登记或升级扩展'),editor('固定版本清单 · JSON 对象',{kind:'skill',id:'',description:'',version:'1.0.0',source:'',sha256:'',permissions:[]})+'<p>支持 '+kindsList+'。请核对来源与摘要。</p>','核对权限变化',async v=>{
      const manifest=values(v.json),preview=await read('preview',{manifest})
      valid(preview)
      dialog(title('新增权限与依赖'),structured(preview.changes)+'<h3>完整清单</h3>'+pre(json(manifest))+'<p>登记后保持停用。</p>','确认登记',()=>write('stage',{manifest}))
    })
    if(item&&['enableExt','disableExt'].includes(op)){
      const enabled=op==='enableExt'
      return dialog(title(enabled?'启用扩展':'停用扩展'),pre(json(item.manifest))+
        '<p>实际调用仍需核对内容、依赖和授权。</p>','确认',()=>write(enabled?'enable':'disable',{id:arg}))
    }
  }
  throw Error('记录已变化，请刷新')
}
function entriesAsText(v:unknown){return Array.isArray(v)?v.join('、'):''}
