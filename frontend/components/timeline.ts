import {action,isRecord,type Detail} from './protocol.js'
import type {ToolOutcome,ToolPreview} from '../../shared/tool-activity.js'

export type Line={kind:'user'|'answer'|'tool';text:string;seq:number;generation:number;preview?:ToolPreview;outcome?:ToolOutcome}
type Page={lines:Line[];cursor:number;more:boolean}

// The only source of conversation history is committed interaction facts.
// Paginate by fact cursor, not message text (identical questions are legitimate).
export class Timeline {
  private pages:Page[]=[]
  private position=0
  private request=0
  error=''
  reset() {
    this.request++
    this.pages=[]
    this.position=0
    this.error=''
  }
  get number(){return this.position+1}
  get more(){return !!this.pages[this.position]?.more}
  get lines(){return this.pages[this.position]?.lines??[]}
  async load(d:Detail,move=0) {
    if(d.legacy) return
    const seq=++this.request
    let index=this.position+move
    if(index<0 || index>this.pages.length)return
    let cursor=index?this.pages[index-1].cursor:0
    if(this.pages[index]?.lines.length===80 && move===0 && !this.more)index++
    if(index===this.pages.length && index)cursor=this.pages[index-1].cursor
    try {
      for(;;){
        const result=await action('conversation',{job_id:d.job_id,after:cursor,through_event:d.event})
        if(seq!==this.request)return
        if(!Array.isArray(result.items))throw Error('无法识别对话记录')
        const lines:Line[]=[]
        for(const item of result.items){
          if(!isRecord(item)||typeof item.cursor!=='number'||item.cursor<=cursor)throw Error('历史游标异常')
          cursor=item.cursor
          if(!['user','assistant','tool'].includes(String(item.kind)))continue
          lines.push({kind:item.kind==='assistant'?'answer':item.kind==='tool'?'tool':'user',
            ...(item.kind==='tool'?{preview:item.preview as ToolPreview|undefined,outcome:item.outcome as ToolOutcome|undefined}:{}),
            text:String(item.kind==='tool'?item.name??'工具调用':item.text??''),seq:Number(item.seq),generation:Number(item.generation)})
        }
        this.error=''
        if(!lines.length&&index>0){this.pages[index-1].more=false;return result.newer===true}
        this.pages[index]={cursor,lines,more:result.more===true}
        if(index)this.pages[index-1].more=true
        this.position=index
        if(result.newer===true)return true
        // Open at the latest committed page. Keep older pages user-controlled.
        if(move || !this.more || !lines.length || index>=24)break
        index++
      }
    } catch(err){if(seq===this.request)this.error=String(err)}
  }
}
