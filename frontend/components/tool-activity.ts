import {escapeHTML as e} from './readable.js'
import {locale,t} from './i18n.js'
import type {Line} from './timeline.js'

const text=(zh:string,en:string)=>locale()==='en'?en:zh
const labels:Record<string,[string,string]>={
  exec_command:['执行命令','Run command'],run:['执行命令','Run command'],write_stdin:['终端交互','Terminal I/O'],
  read:['读取','Read'],write:['写入','Write'],edit:['编辑','Edit'],
  read_file:['读取','Read'],write_file:['写入','Write'],edit_file:['编辑','Edit'],list_files:['列出文件','List files'],
  apply_patch:['应用补丁','Apply patch'],view_image:['查看图片','View image'],ALL_TOOLS:['查看工具','List tools'],
  wait:['等待结果','Wait'],web__run:['搜索','Search'],'web.run':['搜索','Search'],web_search:['搜索','Search'],
  web_search_preview:['搜索','Search'],web_search_call:['搜索','Search'],file_search_call:['搜索文件','Find files'],
  tool_search_call:['查找工具','Find tools'],local_shell_call:['执行命令','Run command'],
  code_interpreter_call:['运行代码','Run code'],image_generation_call:['生成图片','Generate image']
}
function title(name:string){
  const short=name.replace(/^(?:functions\.|mcp__box__)/,'')
  // Older records contain only the wrapper. Never guess what it ran.
  return Object.hasOwn(labels,short)?text(...labels[short]):text('工具调用','Tool call')
}
function state(line:Line){
  const r=line.outcome
  if(line.preview?.denied)return r?.started?text('部分未执行','Partly denied'):text('未执行','Denied')
  if(r?.skipped)return text('已跳过','Skipped')
  if(r?.uncertain)return text('结果待核对','Uncertain')
  if(r?.timeout)return text('超时','Timed out')
  if(r?.interrupted)return text('已中断','Interrupted')
  if(r?.code)return text('退出 ','Exit ')+r.code
  if(r?.failed)return text('失败','Failed')
  if((r?.started??0)>(r?.finished??0))return text('未结束','In progress')
  if(r?.code===0)return text('退出 0','Exit 0')
  if(r?.finished||r?.received)return text('已返回','Returned')
  return ''
}
function warning(line:Line){
  const r=line.outcome
  return !!(line.preview?.denied||r?.skipped||r?.uncertain||r?.failed||r?.timeout||r?.interrupted||r?.code)
}
const counts=(line:Line)=>line.preview?.counts??[{name:line.text,count:1}]
const steps=(line:Line)=>line.preview?.steps??[{name:line.text,target:undefined}]
function row(line:Line){
  const calls=steps(line),omitted=counts(line).reduce((n,c)=>n+c.count,0)-calls.length
  const elapsed=line.outcome?.duration_ms
  const duration=elapsed==null?'':elapsed<1000?elapsed+' ms':(elapsed/1000).toFixed(1)+' s'
  return '<li><div class="toolIndex"><span>#'+e(line.seq)+'</span><span class="'+(warning(line)?'toolWarning':'')+'">'+
    e(state(line))+'</span><span>'+e(duration)+'</span></div><div class="toolSteps">'+
    calls.map(({name,target},index)=>(omitted>0&&index===calls.length-1?'<small>… +'+omitted+'</small>':'')+
      '<div><strong>'+e(title(name))+'</strong> <code>'+e(name)+'</code>'+
      (target?'<samp data-user-content>'+e(target)+'</samp>':'')+'</div>').join('')+
    (line.preview?.denied?'<span>'+e(t(line.preview.denied))+'</span>':'')+'</div></li>'
}

// Keep user and assistant messages and every session boundary in place.
export function toolGroup(lines:Line[],start:number){
  let end=start+1
  while(lines[end]?.kind==='tool'&&lines[end].generation===lines[start].generation)end++
  const group=lines.slice(start,end),names=new Map<string,number>()
  let total=0
  for(const line of group)for(const {name,count} of counts(line)){
    const label=title(name)
    names.set(label,(names.get(label)??0)+count)
    total+=count
  }
  const list=[...names].map(([name,n])=>name+(n>1?' ×'+n:''))
  const summary=list.slice(0,3).join(' · ')+(list.length>3?' +'+(list.length-3):'')
  const problem=group.filter(warning)
  const status=problem.length>1?text(problem.length+' 次异常',problem.length+' issues'):problem.length?state(problem[0]):''
  const key=lines[start].generation+'-'+lines[start].seq
  return '<details class="toolGroup" data-tools="'+e(key)+'"><summary>'+
    '<span class="toolNames" title="'+e(list.join(' · '))+'">'+e(summary)+'</span>'+
    (status?'<span class="toolWarning">'+e(status)+'</span>':'')+
    '</summary><div class="toolBody"><small>'+e(text('工具调用 · '+total,'Tool calls · '+total))+'</small>'+
    '<ol>'+group.map(row).join('')+'</ol></div></details>'
}

export function latestTools(lines:Line[]){
  let i=lines.length-1
  while(i>=0&&lines[i].kind==='answer')i--
  if(lines[i]?.kind!=='tool')return ''
  while(i>0&&lines[i-1].kind==='tool'&&lines[i-1].generation===lines[i].generation)i--
  return toolGroup(lines,i)
}
