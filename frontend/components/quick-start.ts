import {action,type StorageSummary,type WorkspaceSummary} from './protocol.js'
import {workspaceHome} from './workspace-view.js'
import {storageNotice} from './storage.js'
import {btn,e,icon,pairs} from './view.js'
import {locale,t} from './i18n.js'
const tr=(zh:string,en:string)=>locale()==='en'?en:zh
import {copyPresetHelp,copyPresetLabel,selectFullCopy} from './copy-permissions.js'

const presets=[
  {id:'search',name:'公开检索',scope:'仅文字 · 开启搜索',icon:'search',level:'text',role:'researcher',
    hint:'说明公开问题、时间范围和需要的出处。'},
  {id:'read',name:'审阅文件',scope:'只读选中的副本',icon:'board',level:'read',role:'reviewer',
    hint:'选择已脱敏的副本，说明希望重点核对的部分。'},
  {id:'write',name:'编写代码',scope:'修改并测试 · 仅限副本',icon:'plus',level:'exec',role:'developer',
    hint:'描述接口、预期输出和文件名。可从空目录开始。'},
  {id:'exec',name:'测试或建模',scope:'副本内执行 · 断网',icon:'terminal',level:'exec',role:'analyst',
    hint:'提供公开样本和测试标准，列明希望取回的文件。'}
]
export function quickStart(storage?:StorageSummary,workspaces?:WorkspaceSummary[]){
  return `${workspaces?workspaceHome(workspaces):''}<section class="quickStart${workspaces?' workPresets':''}">
    <div class="row"><h2>按任务选权限</h2>${btn('environment','检查本机环境')}</div>
    ${workspaces?'':'<p>原项目留在本机。只交付你选中的副本，启动前可以再缩小范围。</p>'}
    <div class="wrap">${btn('preset',copyPresetLabel,'full','primary')}<small>${copyPresetHelp}</small></div>
    <div class="quickGrid">${presets.map(p=>`<button type="button" data-do="preset" data-arg="${p.id}">
      ${icon(p.icon)}<strong>${p.name}</strong><small>${p.scope}</small></button>`).join('')}</div>
    ${storageNotice(storage)}
    <div class="wrap">${btn('storage','保存位置与 WSL')}${storage&&!storage.fallback?`<small class="storageSummary">${e(storage.folder)}</small>`:''}
      ${workspaces?'':btn('quickSites','管理站点与限额')+btn('quickAssistants','设置助手权限上限')}</div>
  </section>`
}

// Presets are only initial form choices. They never attach files, select a
// backup site, grant new authority to an assistant or submit the form.
export function applyPreset(form:HTMLFormElement,key:string){
  const preset=presets.find(p=>p.id===(key==='full'?'write':key))
  if(!preset)return
  const field=(name:string)=>form.elements.namedItem(name) as HTMLSelectElement
  const role=field('role'),access=field('access')
  const task=field('task') as unknown as HTMLTextAreaElement
  const search=form.elements.namedItem('public_search') as HTMLInputElement|null
  if([...role.options].some(o=>o.value===preset.role))role.value=preset.role
  role.dispatchEvent(new Event('change'))
  if(key==='full'&&selectFullCopy(form)){
    task.placeholder=t(preset.hint)
    task.focus()
    return
  }
  const available=(level:string)=>[...access.options].some(o=>o.value===level&&!o.disabled)
  const allowed=available(preset.level)
  if(allowed)access.value=preset.level
  else if(key==='write'||key==='full')access.value=['write','read','text'].find(available)??'text'
  if(search)search.checked=key==='search'&&!search.disabled
  access.dispatchEvent(new Event('change'))
  if(!allowed||key==='full'||key==='search'&&!search?.checked){
    form.querySelector<HTMLElement>('#ceilingHint')!.textContent+=t('。此预设超出当前助手的权限，请核对本次范围。')
  }
  task.placeholder=t(preset.hint)
  task.focus()
}

function formatBytes(bytes:unknown){
  if(typeof bytes!=='number'||!Number.isFinite(bytes)||bytes<0)return '—'
  if(bytes<1024)return bytes+' B'
  const n=Math.min(Math.floor(Math.log(bytes)/Math.log(1024)),4)
  return (bytes/1024**n).toFixed(1)+' '+['B','KiB','MiB','GiB','TiB'][n]
}

export async function environmentDialog(dialog:(title:string,html:string)=>void){
  dialog('检查本机环境','<p role="status">正在检查本机隔离环境与终端。不会查询模型站点或读取项目文件。</p>')
  const [info,doctor]=await Promise.all([
    action('local_environment',{op:'inspect'}),
    action('local_doctor',{sandbox:false}).catch(()=>undefined)
  ])
  if(info.local_only!==true||!Array.isArray(info.tools))throw Error('本机检查回执不完整')
  const advice:Record<string,string>={
    demo:'演练仅在本机统计文字和数字。',
    platform:'当前服务未运行在 Windows 上。可创建待确认任务。交互终端需要 Windows 与 WSL。',
    sandbox:t('隔离环境未就绪。请先核对所选 WSL 发行版。需要创建镜像时，按使用手册运行 SetupSandbox。它会下载组件并构建镜像，自检通过后将它设为默认镜像。'),
    cli:t('镜像缺少官方 CLI 或配套组件。请先在「工具镜像与依赖」核对当前镜像。需要重建时，按使用手册运行 SetupSandbox。它会下载组件，自检通过后切换默认镜像。'),
    terminal:'本机终端检查未通过，请检查 WSL 中的伪终端和回环连接。',
    execution:'终端可用。执行命令还需要 Landlock ABI 3 和 libseccomp2，可先使用文字、只读或读写副本。',
    ready:'本机终端与命令隔离均已就绪。派单时仍需单独选择站点和权限。'
  }
  const state=(ok:unknown)=>ok===true?'可用':'未就绪'
  const checked=info.reason!=='platform'&&info.reason!=='demo'
  const syncLabel=(entry:unknown)=>{
    const item=entry as {present?:boolean,skill_synced?:boolean}|undefined
    if(!item?.present)return t('未检测到')
    return item.skill_synced?t('已同步'):t('待同步')
  }
  const docStorage=doctor?.storage as {ok?:boolean,error?:string,total_bytes?:number,jobs_count?:number,orphan_assets_count?:number,disk_free_bytes?:number}|undefined
  const docProfiles=doctor?.profiles as {ok?:boolean,issue?:string|null,provider_count?:number}|undefined
  const docClients=doctor?.clients as {codex?:unknown,antigravity?:unknown}|undefined
  const diskSummary=!docStorage?'—':docStorage.ok===false?t('异常')+(docStorage.error?' · '+t(docStorage.error):'')
    :`${formatBytes(docStorage.total_bytes)} (${tr(`${docStorage.jobs_count??0} 任务 · ${docStorage.orphan_assets_count??0} 孤立素材`,`${docStorage.jobs_count??0} tasks · ${docStorage.orphan_assets_count??0} orphans`)})`
  const doctorSection=doctor&&!doctor.demo?`<h3>本机诊断与同步汇总（Doctor）</h3>${pairs([
    ['发行版本',doctor.version??'—'],
    ['配置状态',docProfiles?.ok===false?t('异常')+(docProfiles.issue?' · '+t(docProfiles.issue):''):t('正常')+' · '+(docProfiles?.provider_count??0)],
    ['磁盘合计',diskSummary],
    ['磁盘可用',formatBytes(docStorage?.disk_free_bytes)],
    ['Codex 技能同步',syncLabel(docClients?.codex)],
    ['Antigravity 技能同步',syncLabel(docClients?.antigravity)]
  ])}`:''
  dialog('本机环境',`<p class="${info.reason==='ready'?'':'alert'}">${e(advice[String(info.reason)]??'未确认本机状态')}</p>
    ${info.execution&&Number(info.landlock_abi)===3?'<p class="alert">'+t('软件源下载需要 Landlock ABI 4。关闭下载后仍可使用工作区 CLI。')+'</p>':''}
    ${pairs([['服务平台',info.platform],['Node.js',info.node],['断网沙箱',checked?state(info.sandbox):'未检查'],
      ['官方 CLI 组件',info.sandbox?state(info.cli):'未检查'],['交互终端',info.cli?state(info.terminal):'未检查'],
      ['命令隔离',info.terminal?state(info.execution):'未检查'],['沙箱内存',info.memory_gib?info.memory_gib+' GiB':'未检查'],
      ['命令私有回环',info.loopback===true?'开启':info.loopback===false?'关闭':'未检查']])}
    ${info.stage?pairs([['检查阶段',info.stage],['WSL 状态',info.distro_error||'—'],
      ['缺少的组件',Array.isArray(info.missing_tools)&&info.missing_tools.length?info.missing_tools.join('、'):'—'],['Landlock ABI',info.landlock_abi??'未确认']]):''}
    ${info.distro_error==='restricted_userns'?'<p class="alert">bwrap 无法创建隔离环境，Ubuntu 已开启 AppArmor 用户命名空间限制。请核对发行版提供的 bubblewrap 配置和拒绝日志，按 SANDBOX.md 排查。无需关闭全局保护。</p>':
      info.distro_error==='bwrap_probe'?'<p class="alert">bwrap 启动测试失败。请检查所选 Ubuntu 的用户命名空间与 bubblewrap 软件包。</p>':''}
    ${doctorSection}
    ${info.tools.length?'<h3>镜像中的工具</h3><p>'+e(info.tools.join(' · '))+'</p>':''}
    <p>只检查本机，不读取项目文件或凭据。站点连通性、模型支持和余额仍需另行确认。</p>
    <div class="wrap">${btn('environment','重新检查')}${btn('storage','磁盘与保存位置')}${btn('quickSites','管理站点与限额')}${btn('settings','返回设置')}</div>`)
}
