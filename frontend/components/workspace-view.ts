import {persistentMarkup} from './workflow-view.js'
import {treeMarkup} from './import-tree.js'
import type {ManifestRow} from '../../shared/copy-manifest.js'
import {locale,t} from './i18n.js'
import {btn,copyReportMarkup,e} from './view.js'
import type {CopyReport,WorkspaceMode,WorkspaceSummary} from './protocol.js'

export const accessLabels={read:'只看文件',write:'修改副本',exec:'修改并测试'}
export const modeLabels={auto:'自动开始',commands:'运行命令前问我',confirm:'每次开始前问我'}
export const startLabel=(mode:WorkspaceMode)=>mode==='confirm'?'导入并核对':'导入并开始'
export const amount=(bytes:number)=>bytes<1024?bytes+' B':bytes<1048576?Math.ceil(bytes/1024)+' KiB':(bytes/1048576).toFixed(1)+' MiB'
export function summary(w:WorkspaceSummary){
  return [w.assistant_id==='default'?t('默认助手'):w.assistant_id,w.provider,t(accessLabels[w.access]),
    t(modeLabels[w.mode]),...(w.compute?.workspace_cli?[t('工作区 CLI')]:[]),...(w.persistent_default?[t('持久开发')]:[]),...(w.files_only?[t('仅指定文件')+' ('+w.count+')']:[]),
    ...(w.trust_instructions?[t('信任项目说明（自动导入）')]:[t('不信任项目说明（手动勾选）')]),t(w.public_search?'公开搜索已开启':'公开搜索已关闭')].join(' · ')
}
export function option(value:string,label:string,selected=false){
  return `<option value="${e(value)}"${selected?' selected':''} data-user-content>${e(label)}</option>`
}
export function workspaceHome(items:WorkspaceSummary[]){
  return `<section class="workStart" id="workStart" data-versions="${e(items.map(w=>w.version).join(','))}">
    <div class="row"><h1>开始工作</h1>${btn('workspace','管理工作区','manage')}</div>
    <div class="workPrompt">
      <textarea id="workTask" aria-keyshortcuts="Control+Enter Meta+Enter" aria-label="交给助手的任务" rows="2" maxlength="16000" placeholder="告诉助手要做什么，例如检查项目并运行测试"></textarea>
      ${persistentMarkup()}
      <div class="workActions">
        ${items.length?`<select id="workProject" aria-label="选择工作区">${items.map(w=>option(w.bundle,w.bundle)).join('')}${option('',t('＋ 导入其他项目'))}</select>`:'<span>先选一次项目，以后直接开始。</span>'}
        <small>Ctrl + Enter</small>
        ${btn('workspace',items.length?'导入并开始':'导入工作区','start','primary')}
      </div>
    </div>
    <div class="workMeta">
      <small id="workSummary" data-user-content></small>
      ${btn('workspace','项目设置','current')}
    </div>
  </section>`
}
export type ProjectNotes={file:string,text:string,truncated:boolean}
export type ProjectSkip={ignored:number,limit:number,oversize:number,unsafe:number}
export type ProjectPreview=Partial<CopyReport>&{bundle:string,version:number,identity:string,empty_folder?:boolean,count:number,bytes:number,notes:ProjectNotes[],note_count?:number,skipped:ProjectSkip,suggestions:string,files:string[],copy_report?:CopyReport,manifest?:ManifestRow[],preview_sha256?:string}
export function skippedNotice(s?:ProjectSkip){
  if(!s)return ''
  const names={ignored:'忽略规则',oversize:'文件过大',limit:'超过容量',unsafe:'受限文件'}
  return (Object.keys(names) as (keyof ProjectSkip)[]).filter(k=>s[k]).map(k=>t(names[k])+' '+s[k]).join(' · ')
}
export function previewMarkup(p:ProjectPreview,selected:Set<string>,trusted=false){
  const skills=p.files.filter(file=>/(?:^|\/)SKILL\.md$/i.test(file)).length
  const report=p.copy_report??{
    warnings:p.warnings??[],warning_count:p.warning_count??p.warnings?.length??0,
    restricted:p.restricted??[],restricted_count:p.restricted_count??Math.max(p.skipped.unsafe,p.restricted?.length??0)
  }
  return `<div class="workPreviewHead"><b>${e(t(p.count+' 个文件 · '+amount(p.bytes)))}</b>
      <small>${e(t('已带入技能'))} · ${skills}</small>
      <small>${e(skippedNotice(p.skipped))}</small></div>
    ${copyReportMarkup(report)}
    ${p.skipped.oversize||p.skipped.limit?`<p class="alert">已跳过超限文件。若模型或素材过大，助手将无法使用这些文件。</p><button type="button" id="workExpand">切换大工程并重新预览</button>`:''}
    ${p.suggestions?`<details><summary>查看建议的忽略规则</summary><pre>${e(p.suggestions)}</pre>
      <button type="button" id="workSuggest">加入本项目的忽略规则</button></details>`:''}
    ${trusted&&p.notes.length?`<details class="workNotes"><summary>${e(t('已带入项目说明'))} · ${p.note_count??p.notes.length}</summary>
      ${p.notes.map(note=>`<details><summary><code>${e(note.file)}</code></summary>
        <pre>${e(note.text)}</pre>${note.truncated?'<small>仅显示开头部分</small>':''}</details>`).join('')}
      ${(p.note_count??0)>p.notes.length?'<small>仅预览前 500 份说明，完整列表见文件清单。</small>':''}</details>`:
     p.notes.length?`<section class="workNotes"><strong>选择项目说明</strong><p>勾选后会随副本交给助手。</p>
      ${p.notes.map((note,i)=>`<div><label><input type="checkbox" data-note="${i}" ${selected.has(note.file)?'checked':''}><code>${e(note.file)}</code></label>
        <details><summary>查看内容</summary><pre>${e(note.text)}</pre>${note.truncated?'<small>仅显示开头部分</small>':''}</details></div>`).join('')}</section>`:''}
    ${p.empty_folder?`<p>${locale()==='en'?'This folder is empty. Choose write or execute access to let the assistant create the first file.':'这是空文件夹。选择读写或执行权限后，助手可以创建第一个文件。'}</p>`:p.manifest?.length?treeMarkup():'<details><summary>查看文件清单</summary><pre>'+e(p.files.join('\n'))+'</pre></details>'}`
}
