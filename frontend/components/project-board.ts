import {post,type Detail,type Page as HistoryPage} from './protocol.js'
import {btn,e,syncText as tr} from './view.js'

type Note={
  from_job_id:string; to_job_id?:string; at:number; summary:string
  kind:'progress'|'question'|'handoff'|'done'
}
type Page={available:false}|{available:true; items:Note[]; next_cursor:number; has_more:boolean}

function message(note:Note,id:string) {
  const {from_job_id:from,to_job_id:to}=note
  const kind={progress:tr('进度','Progress'),question:tr('问题','Question'),handoff:tr('交接','Handoff'),done:tr('完成','Done')}
  const direction=!to?tr('项目广播','Project broadcast'):to===id?tr('发给本任务','To this task'):tr('发给 ','To ')+to.slice(0,8)
  const time=new Date(note.at).toLocaleString(undefined,{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})
  return `<li><div><b>${e(kind[note.kind])}</b><time>${e(time)}</time></div>
    <small>${from===id?'':e(from.slice(0,8))+' · '}${e(direction)}</small>
    <p dir="auto" data-user-content>${e(note.summary)}</p></li>`
}

// Only keep one verified page. After a revocation even an empty page can
// have a next cursor. Never infer the next cursor from the visible rows.
export class ProjectBoard {
  private key=''
  private page?:Page
  private version=0
  private loading=false
  private failed=false
  private retryAt=0

  reset(){
    ++this.version
    this.key=''
    this.retryAt=0
    this.page=undefined
    this.loading=this.failed=false
  }

  invalidated(history:HistoryPage){
    if(!this.key)return false
    const includes=(id:string)=>this.page?.available&&this.page.items.some(n=>n.from_job_id===id||n.to_job_id===id)
    return !!(history.reset_history||
      history.moves?.some(move=>move.bucket!=='main'&&(this.loading||includes(move.id)))||
      history.jobs.some(job=>job.status==='cancelled'&&includes(job.id)))
  }

  bind(d:Detail,signal:AbortSignal,redraw:()=>void){
    const candidate=d.bundle&&!d.demo&&!d.legacy&&(!d.bucket||d.bucket==='main')&&d.status!=='cancelled'
    const key=candidate?JSON.stringify([d.job_id,d.bundle,d.revision,d.scope_conflict,d.workspace_notice,d.tools,d.network,d.level]):''
    if(this.key===key&&(!this.retryAt||Date.now()<this.retryAt))return
    this.reset()
    this.key=key
    if(key)void this.read(d.job_id,false,signal,redraw)
  }

  async read(job_id:string,more:boolean,signal:AbortSignal,redraw:()=>void){
    if(!this.key||this.loading||more&&!(this.page?.available&&this.page.has_more))return
    const after_cursor=more&&this.page?.available?this.page.next_cursor:0
    const version=++this.version
    this.loading=true
    const visible=this.page?.available
    if(visible)redraw()
    try{
      const page=await post<Page>('action',{action:'local_project_board',job_id,after_cursor,limit:5},undefined,signal)
      if(signal.aborted||version!==this.version)return
      this.page=page
      this.failed=false
    }catch{
      if(signal.aborted||version!==this.version)return
      if(!visible)this.retryAt=Date.now()+30000
      this.failed=!!visible
      this.page=visible?{available:true,items:[],next_cursor:0,has_more:false}:undefined
    }
    this.loading=false
    redraw()
  }

  view(id:string){
    const page=this.page
    if(!page?.available)return ''
    const busy=this.loading?tr('正在读取…','Loading…'):''
    const empty=this.failed?tr('读取失败，请刷新。','Could not load. Try refreshing.'):
      page.has_more?tr('本页没有可见留言。','No visible notes on this page.'):tr('暂无留言','No notes yet')
    return `<section id="projectBoard" aria-labelledby="boardTitle" aria-busy="${this.loading}">
      <h3><span id="boardTitle">${tr('项目协作板','Project Board')}</span>${btn('boardRefresh',tr('刷新','Refresh'),'','',busy)}</h3>
      <small title="untrusted_worker_output">${tr('助手输出未经验证','Untrusted worker output')}</small>
      ${page.items.length?'<ol>'+page.items.map(item=>message(item,id)).join('')+'</ol>':'<p role="status">'+empty+'</p>'}
      ${page.has_more?btn('boardMore',tr('加载更多','Load more'),'','',busy):''}
    </section>`
  }
}
