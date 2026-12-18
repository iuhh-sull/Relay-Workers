import type {Detail} from './protocol.js'
import {locale} from './i18n.js'
import {escapeHTML as e} from './readable.js'

const tr=(zh:string,en:string)=>locale()==='en'?en:zh
export const liveChanges=(d:Detail)=>d.status==='running'&&d.changes?.files.length?d.changes:undefined
export const previewAction=()=>tr('查看运行中变更','View live changes')

export function changesPanel(d:Detail,renderPatch:(patch:string)=>string){
 const state=liveChanges(d)
 if(!state)return ''
 const stamp=new Date(state.at).toLocaleString(locale()==='en'?'en':'zh-CN',{hour12:false})
 const labels={
  added:tr('新增','Added'),modified:tr('修改','Modified'),deleted:tr('删除','Deleted'),
  binary:tr('二进制文件','Binary file'),large:tr('大文件','Large file'),
  private:tr('敏感内容已隐藏','Sensitive text hidden'),budget:tr('超出预览范围','Preview limit')
 }
 const lines=state.files.map(row=>{
  const note=row.skipped?' · '+labels[row.skipped]:''
  return '<div class="wrap"><strong>'+labels[row.status]+'</strong><code data-user-content>'+e(row.file)+
   '</code><small>'+e(row.before)+' → '+e(row.after)+' B'+e(note)+'</small></div>'
 }).join('')
 const more=state.count>state.files.length?tr('仅列出部分文件。','Only some files are shown.'):''
 const incomplete=state.incomplete?tr('部分文件无法核对。','Some files could not be checked.'):''
 return '<section class="entry"><div class="wrap"><h3>'+tr('运行中变更','Live changes')+' · '+e(state.count)+
  '</h3><small>'+tr('上次检查','Last checked')+' '+e(stamp)+'</small></div>'+
  '<p>'+tr('与输入副本对比，检查点保存后刷新。最终变更以回收结果为准。','Compared with the input copy. Refreshes after each checkpoint. Review final changes after collection.')+
  ' '+more+' '+incomplete+'</p>'+lines+
  (state.patch?'<h3>'+tr('文本差异 · 已脱敏','Text diff · Redacted')+'</h3>'+renderPatch(state.patch):'')+'</section>'
}
