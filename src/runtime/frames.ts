import {fail} from '../policy.js';
import {randomUUID} from 'node:crypto';
type Frame={code:number,end:boolean,data:string};
/** Hold data until relay success. At most one bounded chunk per PTY poll. */
export class Frames {
 private chunks:Buffer[]=[];
 private bytes=0;
 private body?:Buffer;
 private offset=0;
 private code=200;
 private started=false;
 private keepAlive=false;
 discardAttempt(){
  if(this.body||this.offset)fail('响应已开始交付，禁止重试');
  this.chunks=[];this.bytes=0
 }
 emit(data:string){
  if(/^:[^\r\n]*\r?\n\r?\n$/.test(data)){this.keepAlive=true;return}
  const chunk=Buffer.from(data);
  if((this.bytes+=chunk.length)>16*1024*1024||this.chunks.length>=65536)fail('终端响应超过缓冲限制');
  this.chunks.push(chunk)
 }
 // Finish only the CLI's local exchange. The notice is never committed as
 // model output, a task result, token usage or an execution receipt.
 notice(model:string,text:string,label='本机权限提示'){
  this.discardAttempt();
  const item={id:'msg_local_'+randomUUID(),type:'message',role:'assistant',status:'completed',
   content:[{type:'output_text',text:'【'+label+'】'+text,annotations:[]}]};
  const response={id:'resp_local_'+randomUUID(),model,object:'response',created_at:Math.floor(Date.now()/1000)};
  const events=[
   {type:'response.created',response:{...response,status:'in_progress',output:[]}},
   {type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress',content:[]}},
   {type:'response.output_text.delta',output_index:0,content_index:0,item_id:item.id,delta:item.content[0].text},
   {type:'response.output_item.done',output_index:0,item},
   {type:'response.completed',response:{...response,status:'completed',output:[item]}}
  ];
  events.forEach((e,sequence_number)=>this.emit('event: '+e.type+'\ndata: '+JSON.stringify({...e,sequence_number})+'\n\n'));
  this.finish(200,'')
 }
 finish(code:number,data:string){
  if(code===200){
   if(data)this.emit(Buffer.from(data,'base64').toString('utf8'));
   this.body=Buffer.concat(this.chunks);
  }else{
   this.body=Buffer.from(this.started?'event: error\ndata: {"type":"error","code":"stream_interrupted","message":"Check workbench"}\n\n':'{"error":{"message":"Check workbench"}}');
  }
  this.chunks=[];this.code=code;this.keepAlive=false;
 }
 take(capacity:number):Frame[]{
  if(capacity<=0)return [];
  if(this.body){
   const chunk=this.body.subarray(this.offset,this.offset+262144);
   this.offset+=chunk.length;
   const end=this.offset===this.body.length;
   if(end)this.body=undefined;
   return [{code:this.code,data:chunk.toString('base64'),end}]
  }
  if(!this.keepAlive)return [];
  this.keepAlive=false;this.started=true;
  return [{code:200,data:Buffer.from(': connected\n\n').toString('base64'),end:false}]
 }
}
