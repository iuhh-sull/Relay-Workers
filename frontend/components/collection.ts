import {locale,t} from './i18n.js'
import {escapeHTML as e} from './readable.js'
import {post,type Data,type Detail} from './protocol.js'

export type CollectionSummary={
  mode:'review'|'merge',changed:number,collected:number,merged:number,pending:number,
  conflicts:number,omitted:number,complete:boolean,last_full_sync?:number,can_inherit:boolean,
  available?:boolean,writable?:boolean,issue?:string,recovery_only?:boolean,undone?:number
}
type Item={file:string,status:'added'|'modified'|'deleted',sha256:string|null,host_sha256?:string|null,
  bytes:number,collected:boolean,merged:boolean,conflict?:boolean,reason?:string,undone?:boolean,reapply?:string,review?:string}
type Page=CollectionSummary&{job_id:string,reply:number,manifest?:string,offset:number,has_more:boolean,items:Item[],
  undo?:{batch:string,files:string[],bytes:number,additions:number,unconfirmed:number,
    batches:number,stored_bytes:number,earlier_unconfirmed:number}}
type Policy={mode:CollectionSummary['mode'],delete_files?:boolean,delete_after_command?:boolean,locked?:boolean,after_command?:boolean,can_stream?:boolean,bundle:string,version:number,workspace_version:number,writable:boolean}
type Host={
  dialog:(title:string,html:string,caption?:string,submit?:()=>Promise<void>)=>void,
  current:()=>Detail|undefined,guard:(d:Detail)=>void,refresh:()=>void,warn:(text:string)=>void
}
const tr=(zh:string,en:string)=>locale()==='zh'?zh:en
export const writebackSharingHint=()=>tr('写回的文件可能自动同步到其他工作区。站点或保密级别不同，请使用独立目录。',
  'These files may auto-sync to other workspaces. Use separate folders for different sites or confidentiality levels.')
const button=(arg:string,title:string,primary=false)=>
  `<button type="button" data-do="collection" data-arg="${e(arg)}"${primary?' class="primary"':''}>${e(title)}</button>`
const changed=()=>Error(tr('答复或工作区已变化，请重新核对。','The answer or workspace changed. Check it again.'))
const reasons:Record<string,string>={
  '同步送达待核对，请重新同步工作区':'Delivery is unverified. Sync the workspace again.',
  '本批写回已撤销':'This merge was undone.',
  '已撤销，未再次写回':'Undone. This version stays in the copy.',
  '撤销记录已变化，请重新核对':'The undo record changed. Review this file again.',
  '写回已撤销，请重新核对变更':'Merge undone. Review the changes again.',
  '本机文件有独立修改':'The local version changed independently.',
  '代码或其他成果仍待合并，暂缓更新文档':'Waiting for source files and other changes before updating documentation.',
  '删除需手动核对':'Review the deletion manually.',
  '工作区已变化，未同步本机文件':'The workspace changed. Local files were left intact.',
  '当前副本没有可用的工作区授权':'This copy is not linked to an authorized workspace.',
  '项目忽略规则已排除该文件':'Excluded by workspace rules.',
  '文件超出授权清单':'Outside the approved file list.',
  '项目说明或技能未授权写回':'Writing project instructions or skills is not authorized.',
  '有未回收文件，未确认删除项，请核对工作副本':'Some files were omitted. Deletions are unconfirmed.',
  '写回前本机文件有变化':'The local file changed. Review the current version.',
  '项目不能包含链接、目录联接或特殊文件':'Links, junctions and special files cannot be merged.',
  '本机文件已超过工作区容量':'The local file exceeds the workspace limit.',
  '成果超出工作区单文件容量':'This file exceeds the workspace limit.',
  '原文件超出可恢复容量，请手动核对':'The current file exceeds the 32 MiB recovery limit. Download the result and compare manually.',
  '写回后本机文件有变化，请核对':'The local file changed again. Check the latest contents.',
  '工作区回收设置已变化':'Collection settings changed. Review the current settings.'
}
function message(value:string){
  if(locale()==='zh')return value
  const translated=reasons[value]??t(value)
  return /[\u4e00-\u9fff]/.test(translated)?'Check the saved files and current workspace permissions.':translated
}
async function rpc<T>(args:Data){
  try{return await post<T>('action',{action:'local_collection',...args})}
  catch(error){throw Error(message(error instanceof Error?error.message:String(error)))}
}
function notes(s:CollectionSummary){
  const result:string[]=[]
  if(s.omitted)result.push(tr(`${s.omitted} 项未回收，已暂停自动合并和副本继承。普通变更最多 500 项、单个 32 MiB、合计 64 MiB。请核对已下载文件，超限成果可拆分后重新回收。`,
    `${s.omitted} omitted. Automatic merge and copy inheritance are paused. Up to 500 changes, 32 MiB each and 64 MiB total. Review downloaded files and split oversized results before collecting again.`))
  else if(s.issue)result.push(message(s.issue))
  if(s.conflicts)result.push(tr(`${s.conflicts} 项冲突，本机文件已保留。`,`${s.conflicts} conflicts. Local versions kept.`))
  if(s.undone)result.push(tr(`${s.undone} 项已撤销，相同版本仅保留在副本中。`,`${s.undone} undone. These versions stay in the copy.`))
  if(s.last_full_sync)result.push(tr('最近完整同步','Last full sync')+' '+new Date(s.last_full_sync)
    .toLocaleString(tr('zh-CN','en'),{dateStyle:'short',timeStyle:'short'}))
  return result.map(item=>`<small>${e(item)}</small>`).join('')
}
function overview(s:CollectionSummary){
  const groups=[
    [tr('副本变更','Changed'),s.changed],[tr('任务库已存','Saved'),s.collected],
    [tr('已合并','Merged'),s.merged],[tr('待合并','Pending'),s.pending-(s.undone??0)]
  ]
  return `<div class="collectionCounts">${groups.map(([label,n])=>
    `<span><strong>${e(n)}</strong><small>${e(label)}</small></span>`).join('')}</div>${notes(s)}`
}
function actions(s:CollectionSummary,d:Detail,offset?:number){
  const canMerge=s.writable&&s.mode==='merge'&&!s.omitted&&s.pending>s.conflicts+(s.undone??0)&&s.collected===s.changed
  const preset=s.mode==='merge'?tr('自动合并','Auto-merge'):tr('仅存任务库','Save to task')
  return `<div class="wrap">${button('inspect:'+(offset??0),offset===undefined?
    tr('核对变更','Review changes'):tr('重新核对','Recheck'))}
    ${canMerge?button('collect:'+(offset??0),tr('合并无冲突文件','Merge clean files'),true):''}
    ${s.available&&d.bundle?button('policy:'+d.bundle,tr('回收设置','Collection')+' · '+preset):''}</div>`
}
export function collectionPanel(d:Detail){
  const s=d.collection
  if(!s||d.demo||d.legacy)return ''
  if(s.recovery_only)return button('inspect:0',tr('核对已写回的文件','Review files written before the task stopped'))
  if(!d.manifest||d.partial_manifest||!['answered','sleeping','completed'].includes(d.status))return ''
  const title=s.complete?tr('已同步到工作区','Workspace up to date'):
    s.omitted?tr('副本回收不完整','Incomplete collection'):tr('成果回收','File collection')
  return `<section class="collectionCard" aria-label="${e(title)}">
    <strong>${e(title)}</strong>${overview(s)}${actions(s,d)}</section>`
}
type MergeHunk={id:string,kind:'copy'|'conflict',host_line:number,base:string,host:string,copy:string}
type MergePreview={job_id:string,file:string,can_merge:boolean,reason?:string,clean?:boolean,copy_hunks?:number,conflict_hunks?:number,hunks?:MergeHunk[],host_sha256:string|null,copy_sha256:string,clean_preview?:string}
const pageSize=24
function row(item:Item,index:number){
  const type=item.status==='deleted'?tr('删除','Deleted'):item.status==='added'?tr('新增','Added'):tr('修改','Modified')
  const state=item.merged?tr('已合并','Merged'):item.conflict?tr('有冲突','Conflict'):
    item.undone?tr('已撤销','Undone'):item.collected?tr('待合并','Pending'):tr('未回收','Missing')
  const amount=item.bytes<1024?item.bytes+' B':item.bytes<1048576?Math.ceil(item.bytes/1024)+' KiB':
    (item.bytes/1048576).toFixed(1)+' MiB'
  const replaceable=(item.conflict||item.reapply)&&item.collected&&item.sha256&&item.host_sha256!==undefined
  const mergeable=item.conflict&&item.collected&&item.sha256&&item.host_sha256!==undefined&&item.host_sha256!==null
  return `<li class="collectionItem${item.conflict?' collectionConflict':''}">
    <div><code data-user-content>${e(item.file)}</code>
    <small>${type} · ${e(amount)} · ${state}</small>
    ${item.reason?`<small>${e(message(item.reason))}</small>`:''}</div>
    <div class="wrap">${mergeable?button('merge:'+index,tr('三方/逐块合并','3-way / hunk merge'),true):''}
    ${replaceable?button('resolve:'+index,item.reapply?tr('重新应用','Reapply'):
      item.host_sha256===null?tr('恢复副本','Restore copy'):tr('用副本替换','Use copy')):''}</div>
    </li>`
}
function report(p:Page,d:Detail){
  const pager=p.has_more||p.offset?`<div class="wrap collectionPager">
    ${p.offset?button('inspect:'+Math.max(0,p.offset-pageSize),tr('上一页','Previous')):''}
    <small>${p.offset+1}–${p.offset+p.items.length} / ${p.changed}</small>
    ${p.has_more?button('inspect:'+(p.offset+pageSize),tr('下一页','Next')):''}</div>`:''
  return `<section class="collectionReport">${p.recovery_only?'':overview(p)+actions(p,d,p.offset)}
    ${p.undo?button('undo:0',tr('撤销上次写回','Undo last merge')+' · '+p.undo.files.length+' · '+p.undo.bytes+' B'):''}
    ${p.undo?`<small>${tr('写回恢复点按批逆序撤销，密封数据','Undo newest first. Sealed recovery data')} · ${p.undo.batches} ${tr('批',p.undo.batches===1?'batch':'batches')} · ${p.undo.stored_bytes} B</small>`:''}
    ${p.undo?.earlier_unconfirmed?`<p>${tr('较早批次仍有未完成写回','Interrupted writes in earlier batches')} · ${p.undo.earlier_unconfirmed}</p>`:''}
    ${p.items.length?`<ul>${p.items.map(row).join('')}</ul>`:
    `<p>${tr('本页没有可列出的变更。','No changes on this page.')}</p>`}${pager}</section>`
}
async function policyDialog(host:Host,bundle:string){
  const p=await rpc<Policy>({op:'get',bundle})
  if(p.bundle!==bundle||!Number.isSafeInteger(p.version)||!Number.isSafeInteger(p.workspace_version))throw changed()
  const option=(value:Policy['mode'],title:string,help:string)=>
    `<label><input type="radio" name="collectionMode" value="${value}" ${value===p.mode?'checked':''}
      ${value==='merge'&&!p.writable?'disabled':''}>
      <span><strong>${title}</strong><small>${help}</small>
        ${value==='merge'?`<small role="status" id="collectionSharingHint" hidden>${writebackSharingHint()}</small>`:''}</span></label>`
  const id=crypto.randomUUID()
  host.dialog(tr('工作区回收设置','Workspace collection'),
    `<fieldset class="collectionPolicy"><legend data-user-content>${e(bundle)}</legend>
    ${option('review',tr('只保存到任务库','Save to the task only'),
      tr('在变更页查看和下载成果，原项目保持不变。','Review and download changes. Keep your project untouched.'))}
    ${option('merge',tr('自动合并到本机项目','Merge into the local project'),
      p.writable?tr('每次完整答复后，自动写回无冲突的新增和修改。默认保留删除项供核对。',
        'After each complete answer, write back additions and edits without conflicts. Review deletions manually by default.'):
      tr('这个工作区仅可读取文件。','This workspace is read-only.'))}
    ${p.writable&&p.can_stream?`<label><input type="checkbox" id="collectionLive" ${p.after_command?'checked':''}>
      <span>${tr('命令成功后提前写回','Write back after successful commands')}<small>${tr('IDE 可看到中间改动，可能触发热重载。','Intermediate changes can trigger IDE watchers and hot reload.')}</small></span></label>`:''}
    ${p.writable&&!p.locked?`<label><input type="checkbox" id="collectionDelete" ${p.delete_files?'checked':''}>
      <span>${tr('自动合并时同步删除','Include deletions in automatic merges')}<small>${tr('只删除基线未变的文件，先备份，可按批撤销。','Back up unchanged originals before removing them. Undo by batch.')}</small></span></label>`:''}
    ${p.can_stream&&p.writable&&!p.locked?`<label hidden><input type="checkbox" id="collectionDeleteLive" ${p.delete_after_command?'checked':''}>
      <span>${tr('命令成功后也同步删除','Also delete after successful commands')}<small>${tr('重命名和临时删除也会立即反映到本机。未勾选时等完整答复。','Renames and temporary deletions can reach your project immediately. Leave off to wait for the full answer.')}</small></span></label>`:''}
    </fieldset><p>${tr('此设置适用于该工作区的所有已授权任务。已有成果可在变更页合并。',
      'Applies to authorized tasks in this workspace. Merge existing results from the Changes tab.')}</p>`,
    tr('保存设置','Save settings'),async()=>{
      const selected=document.querySelector<HTMLInputElement>('.collectionPolicy input[type=radio]:checked')
      if(!selected||!['review','merge'].includes(selected.value))throw changed()
      const delete_files=selected.value==='merge'&&!!document.querySelector<HTMLInputElement>('#collectionDelete')?.checked
      const after_command=selected.value==='merge'&&!!document.querySelector<HTMLInputElement>('#collectionLive')?.checked
      const delete_after_command=after_command&&delete_files&&!!document.querySelector<HTMLInputElement>('#collectionDeleteLive')?.checked
      if(selected.value!==p.mode||delete_files!==!!p.delete_files||after_command!==!!p.after_command||delete_after_command!==!!p.delete_after_command){
        const saved=await rpc<Policy>({op:'set',bundle,mode:selected.value,delete_files,after_command,delete_after_command,operation_id:id,
          expected_version:p.version,workspace_version:p.workspace_version})
        if(saved.bundle!==bundle||saved.mode!==selected.value||!!saved.delete_files!==delete_files||!!saved.after_command!==after_command||!!saved.delete_after_command!==delete_after_command||saved.version!==p.version+1)throw changed()
        host.refresh()
      }
    })
  const panel=document.querySelector<HTMLFieldSetElement>('.collectionPolicy')
  if(panel){
    const update=()=>{
      const enabled=panel.querySelector<HTMLInputElement>('input[value="merge"]')?.checked===true
      panel.querySelector<HTMLElement>('#collectionSharingHint')!.hidden=!enabled||!p.writable
      for(const box of panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))box.disabled=!enabled
      const early=panel.querySelector<HTMLInputElement>('#collectionDeleteLive')
      if(early){
        early.disabled=!enabled||!panel.querySelector<HTMLInputElement>('#collectionLive')?.checked||!panel.querySelector<HTMLInputElement>('#collectionDelete')?.checked
        early.closest('label')!.hidden=early.disabled
        if(early.disabled)early.checked=false
      }
    }
    panel.addEventListener('change',update)
    update()
  }
}
export function collectionFlow(host:Host){
  let last:Page|undefined
  function validate(d:Detail,p?:Page){
    host.guard(d)
    const live=host.current()
    if(d.collection?.recovery_only){
      if(!live||live.job_id!==d.job_id||live.status!==d.status||live.event!==d.event||
        !live.collection?.recovery_only||p&&(!p.recovery_only||p.job_id!==d.job_id))throw changed()
      return
    }
    if(!live||live.reply!==d.reply||live.manifest!==d.manifest||!d.manifest||live.partial_manifest||
      !['completed','sleeping','answered'].includes(live.status)||p&&
      (p.job_id!==d.job_id||p.reply!==(d.reply??0)||p.manifest!==d.manifest))throw changed()
  }
  async function show(d:Detail,offset:number,op:'inspect'|'collect'='inspect'){
    validate(d)
    if(d.collection?.recovery_only&&op!=='inspect')throw changed()
    const live=host.current()??d
    const p=await rpc<Page>({op,job_id:d.job_id,offset,limit:pageSize,
      expected_version:live.event,...(op==='collect'?{operation_id:crypto.randomUUID()}:{})})
    validate(d,p)
    if(!Array.isArray(p.items)||p.offset!==offset||p.items.length>pageSize)throw changed()
    if(!p.items.length&&offset>0)return show(d,0)
    last=p
    host.dialog(tr('变更与合并','Changes and merges'),report(p,d))
    host.refresh()
  }
  return async(arg:string):Promise<void>=>{
    const [op,value]=arg.split(':')
    if(op==='policy')return policyDialog(host,value)
    const d=host.current(),n=Number(value)
    if(!d||!Number.isSafeInteger(n)||n<0)throw changed()
    if(op==='inspect'||op==='collect')return show(d,n,op)
    const p=last,item=p?.items[n]
    if(op==='undo'&&p?.undo){
      validate(d,p)
      const {files,batch,additions,unconfirmed,batches}=p.undo
      const operation_id=crypto.randomUUID()
      host.dialog(tr('撤销上次写回','Undo last merge'),
        `<p>${tr('只还原写回后没有再改动的文件，保留后续编辑。','Only unchanged files will be restored. Later edits are kept.')}</p>
        ${unconfirmed?`<p>${tr('有未完成的写回，将逐个核对当前版本。','Interrupted writes will be checked individually.')}</p>`:''}
        <pre data-user-content>${e(files.join('\n'))}</pre>
        ${additions?`<label><input id="undoAdded" type="checkbox"> ${tr('同时删除本批新增且未改动的文件','Also remove unchanged files created by this merge')} (${additions})</label>`:''}`,
        tr('核对并撤销','Check and undo'),async()=>{
          validate(d,p)
          const result=await rpc<{restored:string[],skipped:string[],already:string[],missing?:string[],conflicts?:string[],unavailable?:string[],keepable?:{file:string,proof:string}[]}>({op:'undo',job_id:d.job_id,
            confirmed:true,batch,operation_id,remove_additions:document.querySelector<HTMLInputElement>('#undoAdded')?.checked===true})
          const {conflicts=[],missing=[],unavailable=[],keepable=[]}=result
          const keepId=crypto.randomUUID()
          const inspect=p.recovery_only&&batches===1?'':button('inspect:0',tr('查看变更','Show changes'))
          const classified=new Set([...conflicts,...missing,...unavailable])
          const other=result.skipped.filter(file=>!classified.has(file))
          const group=(label:string,paths:string[])=>paths.length?
            `<p>${label}</p><pre data-user-content>${e(paths.join('\n'))}</pre>`:''
          host.refresh()
          host.dialog(tr('撤销结果','Undo result'),`<p>${tr('已还原 ','Restored ')}${result.restored.length}
            · ${tr('已是原版本 ','Already restored ')}${result.already.length} · ${tr('跳过 ','Skipped ')}${result.skipped.length}
            ${conflicts.length?tr(' · 其中冲突 ',' · Including conflicts ')+conflicts.length:''}
            ${missing.length?tr(' · 缺失 ',' · Missing ')+missing.length:''}</p>
            ${result.skipped.length?`<p class="alert">${tr('请先核对本批未还原的文件。处理完本批后才能撤销更早的批次。',
              'Review the files left in this batch. Finish this batch before undoing earlier ones.')}</p>`:''}
            ${group(tr('本机版本冲突','Local conflicts'),conflicts)}
            ${group(tr('本机文件缺失','Missing local files'),missing)}
            ${group(tr('写回前的备份不可用，以下文件未还原。请核对本地备份，确认备份可用后再撤销。',
              'The pre-merge backup is unavailable. These files were not restored. Check your local backup before trying to undo again.'),unavailable)}
            ${group(tr('其他跳过项','Other skipped files'),other)}
            ${keepable.length?`<p class="alert">${tr('勾选后可放弃这些文件在本批的撤销，并删除对应的撤销备份。本机内容或缺失状态保持不变。撤销更早批次时仍会核对同名文件。','Select files to discard their undo backups for this batch. Local files stay unchanged and missing files stay missing. Earlier batches will check these paths again.')}</p>
              ${keepable.map(({file},i)=>`<label><input type="checkbox" id="keepLocal${i}"> <code data-user-content>${e(file)}</code></label>`).join('')}` : ''}
            ${result.skipped.length?button('inspect:0',tr('查看变更','Show changes')):inspect}`,
            keepable.length?tr('保留所选，放弃本批撤销','Keep selected files and discard their undo'):undefined,
            keepable.length?async()=>{
              validate(d,p)
              const keep_local=keepable.filter((_,i)=>document.querySelector<HTMLInputElement>('#keepLocal'+i)?.checked)
              if(!keep_local.length)throw Error(tr('请先勾选要保留的文件。','Select the files to keep first.'))
              const kept=await rpc<{kept:string[],skipped:string[]}>({op:'undo',job_id:d.job_id,batch,operation_id:keepId,confirmed:true,keep_local})
              host.refresh()
              host.dialog(tr('已保留本机版本','Local versions kept'),
                group(tr('已放弃以下文件在本批的撤销','Undo discarded for these files in this batch'),kept.kept)+
                group(tr('本批仍待核对','Still pending in this batch'),kept.skipped)+
                (kept.skipped.length?button('inspect:0',tr('查看变更','Show changes')):inspect))
            }:undefined)
        })
      return
    }
    if(op==='merge'&&p&&item&&item.conflict&&item.sha256&&item.host_sha256){
      validate(d,p)
      const preview=await rpc<MergePreview>({op:'preview_merge',job_id:d.job_id,
        reply:p.reply,manifest:p.manifest,file:item.file,host_sha256:item.host_sha256,reapply:item.reapply,review:item.review})
      validate(d,p)
      if(!preview.can_merge){
        const why=preview.reason==='host_deleted'
          ?tr('本机文件已被删除，请改用「恢复副本」或手工处理。','The local file was deleted. Use Restore copy or compare manually.')
          :preview.reason==='base_unavailable'
          ?tr('缺少与当前冲突匹配的共同祖先基线（例如多轮已合并或继承分支），请改用整文件替换或手工对比。','A matching common ancestor baseline is unavailable (e.g. after earlier merges or inherited branches). Replace the whole file or compare manually.')
          :tr('该文件为二进制、非 UTF-8 或超过 2 MiB，不支持文本逐块合并。可退回清单选择整文件替换或手工对比。','This file is binary, non-UTF-8, or larger than 2 MiB and cannot be hunk-merged. Return to replace the whole file or compare manually.')
        host.dialog(tr('三方合并不可用','3-way merge unavailable'),
          `<p data-user-content><code>${e(item.file)}</code></p>
          <p class="alert">${why}</p>
          <div class="wrap">${button('resolve:'+n,tr('改用整文件替换','Replace whole file'))}${button('inspect:'+p.offset,tr('返回清单','Back to list'))}</div>`)
        return
      }
      const hunks=preview.hunks??[]
      const operation_id=crypto.randomUUID()
      const heading=preview.clean
        ?tr(`无重叠冲突：共 ${preview.copy_hunks} 处副本独立改动，可一键应用三方合并，也可逐块改选「保留本机」。`,`No overlapping conflicts: ${preview.copy_hunks} clean copy hunk(s). Apply 3-way merge directly or choose Keep local on individual hunks.`)
        :tr(`发现 ${preview.conflict_hunks} 处重叠冲突、${preview.copy_hunks} 处独立副本改动。请为每块选择保留方案，写回后同样支持按批撤销。`,`Found ${preview.conflict_hunks} overlapping conflict(s) and ${preview.copy_hunks} clean copy hunk(s). Pick a resolution per hunk; writes remain undoable.`)
      const blocks=hunks.map((h,i)=>{
        const tag=h.kind==='conflict'?tr('重叠冲突','Conflict'):tr('副本改动','Copy edit')
        const def=h.kind==='copy'?'copy':'host'
        return `<fieldset class="mergeHunk${h.kind==='conflict'?' mergeConflict':''}">
          <legend>#${i+1} · ${tag} · ${tr('本机第 ','Local line ')}${h.host_line}</legend>
          <div class="diff" data-user-content><div class="minus"><small>${tr('本机版本','Local')}</small>\n${e(h.host||tr('（空）','(empty)'))}</div>
          <div class="add"><small>${tr('副本版本','Copy')}</small>\n${e(h.copy||tr('（空）','(empty)'))}</div></div>
          <div class="wrap mergeChoices">
            <label><input type="radio" name="hunk_${e(h.id)}" value="copy" ${def==='copy'?'checked':''}>${tr('采用副本','Use copy')}</label>
            <label><input type="radio" name="hunk_${e(h.id)}" value="host" ${def==='host'?'checked':''}>${tr('保留本机','Keep local')}</label>
            ${h.kind==='conflict'?`<label><input type="radio" name="hunk_${e(h.id)}" value="both">${tr('两者都保留（本机在前）','Keep both (local first)')}</label>`:''}
          </div></fieldset>`
      }).join('')
      host.dialog(tr('三方 / 逐块合并','3-way / hunk merge'),
        `<p data-user-content><code>${e(item.file)}</code></p><p class="${preview.clean?'':'alert'}">${heading}</p>
        ${blocks||`<p>${tr('本机与副本内容一致，无需合并。','Local and copy contents already match.')}</p>`}
        <div class="wrap">${button('inspect:'+p.offset,tr('保留本机，返回清单','Keep local and go back'))}</div>`,
        hunks.length?tr(preview.clean?'应用三方合并':'按所选块写回合并',preview.clean?'Apply 3-way merge':'Write merged file'):undefined,
        hunks.length?async()=>{
          validate(d,p)
          const choices:Record<string,'copy'|'host'|'both'>={}
          for(const h of hunks){
            const sel=`#fields input[name="${typeof CSS!=='undefined'&&CSS.escape?CSS.escape('hunk_'+h.id):'hunk_'+h.id}"]:checked`
            const picked=document.querySelector<HTMLInputElement>(sel)?.value
            if(picked==='copy'||picked==='host'||picked==='both')choices[h.id]=picked
          }
          const result=await rpc<{job_id:string,merged:boolean,unchanged?:boolean,file:string}>({op:'resolve_merge',job_id:d.job_id,
            reply:p.reply,manifest:p.manifest,file:item.file,host_sha256:item.host_sha256,reapply:item.reapply,review:item.review,confirmed:true,operation_id,choices})
          if(result.job_id!==d.job_id||result.file!==item.file)throw changed()
          await show(d,p.offset)
          if(result.unchanged)host.warn(tr('所选块均保留了本机内容，未修改文件。','All selected hunks kept local content; file unchanged.'))
        }:undefined)
      return
    }
    if(op!=='resolve'||!p||!item||!(item.conflict||item.reapply)||!item.sha256||item.host_sha256===undefined)throw changed()
    validate(d,p)
    const restoring=item.host_sha256===null,operation_id=crypto.randomUUID()
    const title=item.reapply?tr('重新应用已撤销的版本','Reapply the undone version'):
      restoring?tr('恢复已删除的文件','Restore a deleted file'):tr('替换本机文件','Replace a local file')
    const help=restoring?tr('将在本机重新创建这个文件。','This file will be recreated locally.'):
      tr('副本将覆盖这个文件的本机修改。其他文件不受影响。','The copy will overwrite local edits to this file. All other files stay unchanged.')
    host.dialog(title,`<p data-user-content><code>${e(item.file)}</code></p>
      <p class="alert">${help}</p>
      <details class="collectionHash"><summary>${tr('查看校验值','Compare SHA-256 hashes')}</summary>
      <small>${tr('本机','Local')}</small><code>${e(item.host_sha256??'—')}</code>
      <small>${tr('副本','Copy')}</small><code>${e(item.sha256)}</code></details>
      <div class="wrap">${button('inspect:'+p.offset,tr('保留本机，返回清单','Keep local and go back'))}</div>`,
      item.reapply?tr('确认重新应用','Reapply'):restoring?tr('确认恢复','Restore file'):tr('确认替换','Replace file'),async()=>{
        validate(d,p)
        const result=await rpc<{job_id:string,merged:boolean,file:string}>({op:'resolve',job_id:d.job_id,
          reply:p.reply,manifest:p.manifest,file:item.file,host_sha256:item.host_sha256,reapply:item.reapply,review:item.review,confirmed:true,operation_id})
        if(!result.merged||result.job_id!==d.job_id||result.file!==item.file)throw changed()
        await show(d,p.offset)
      })
  }
}
