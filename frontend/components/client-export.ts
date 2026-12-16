import {action,isRecord} from './protocol.js'
import {btn,e,pairs,pre} from './view.js'

const adapters=new Map([['claude-code','Claude Code'],['agy','Antigravity'],['opencode','OpenCode'],['cursor','Cursor'],
 ['codex','Codex'],['codex-cli','Codex CLI'],['deepseek','DeepSeek'],['api','本机 API']])
const levels=new Map([['text','仅文字'],['read','只读副本'],['write','读写副本'],['review','执行 · 逐条确认'],['exec','执行 · 沙箱内允许']])
type Dialog=(title:string,fields:string,caption?:string,handler?:(fields:Record<string,string>)=>Promise<void>)=>void

// Generate only the local preflight. Reading the selected bundle, creating
// a grant and writing the configuration remain explicit owner CLI actions.
export async function clientExport(dialog:Dialog,provider:string){
 const {sites,commands,inbox}=await action('local_sites',{op:'list'})
 const row=Array.isArray(sites)&&sites.find(s=>s.provider===provider)
 if(!row||row.backend!=='codex'||row.policy?.paused||!isRecord(commands)||typeof commands.client!=='string'||
    !/^[a-z][a-z0-9_-]{1,30}$/.test(provider))throw Error('请先核对交互站点和启用状态')
 const client=commands.client
 const names:string[]=row.policy?.models?.length?row.policy.models:[row.model]
 const options=(values:Map<string,string>)=>[...values].map(([id,name])=>'<option value="'+e(id)+'">'+e(name)+'</option>').join('')
 dialog('生成客户端配置命令',pairs([['站点',provider],['地址',row.site],['路由',row.upstream_gateway?'上游网关':'直连']])+
  '<div class="grid"><label>客户端<select name="adapter">'+options(adapters)+'</select></label>'+
  '<label>模型<select name="model">'+options(new Map(names.map(v=>[v,v])))+'</select></label></div>'+
  '<label>本入口派单范围<select name="level">'+options(levels)+'</select></label>'+
  '<section id="fixedBundle" hidden><label>材料包编号<input name="bundle" maxlength="64" placeholder="例如 unit" autocomplete="off" spellcheck="false"></label>'+
  '<small>在下面的收件目录里放入同名子目录，只放可以交付的副本。支持 .gitignore、.relayignore 和 .relayprivacy。</small>'+
  pre(inbox)+'<p>授权后客户端可读取该入口任务的答复，答复可能引用副本内容。请同时核对客户端和模型服务的可见范围。</p></section>'+
  '<p>仅生成 PowerShell 预览命令。工作台不会读取材料、修改客户端或授权。每次任务启动仍由本人确认。</p>',
  '生成预览命令',async fields=>{
   const {adapter,level,model}=fields
   if(!adapters.has(adapter)||!levels.has(level)||!names.includes(model)||!/^[a-z0-9][a-z0-9.:/_-]{0,95}$/i.test(model))
    throw Error('请核对客户端、模型与派单范围')
   const bundle=fields.bundle?.trim()
   if(level!=='text'&&!/^[A-Za-z0-9_-]{1,64}$/.test(bundle??''))throw Error('请填写材料包编号，只能用字母、数字、短横线或下划线')
   const args=level==='text'?'':" --bundle '"+bundle+"' --copy "+(level==='review'?'exec --command-review':level)
   const preview=client+" prepare "+adapter+" --mode live --access dispatch --provider '"+provider+"' --model '"+model+"'"+args
   dialog('客户端授权预览',pairs([['客户端',adapters.get(adapter)],['站点',provider],['模型',model],['范围',levels.get(level)]])+
    pre(preview)+'<p>在 PowerShell 7 中运行。核对返回的站点、模型'+(args?'、文件清单、权限和摘要':'')+
    '后，按 next 提示补全同一条命令。生成后查看 config 指向的配置片段，按需合并。</p>'+
    '<div class="wrap">'+btn('siteClient','重新选择',provider)+btn('siteLimits','返回站点列表')+'</div>')
  })
 const level=document.querySelector<HTMLSelectElement>('#fields [name=level]')!
 const branch=document.getElementById('fixedBundle')!
 const field=branch.querySelector('input')!
 level.onchange=()=>{branch.hidden=field.disabled=level.value==='text';field.required=!branch.hidden}
 level.dispatchEvent(new Event('change'))
}
