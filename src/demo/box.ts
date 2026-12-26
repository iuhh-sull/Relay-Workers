// Rehearsal PTY adapter. It accepts text only, never executes the input and
// has no filesystem, shell or network primitives. Export still uses real save().
import {randomUUID} from 'node:crypto';
import {StringDecoder} from 'node:string_decoder';
import {setTimeout as delay} from 'node:timers/promises';
import {fail,textFile,type Files} from '../policy.js';
import type {Launch} from '../runtime/rollover.js';

type Item={role:'user'|'assistant',id:string,content:string};
const encode=(s:string)=>Buffer.from(s).toString('base64');
const plain=(s:string)=>s.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g,'').replaceAll('\n','\r\n');
class Session {
 private decoder=new StringDecoder('utf8');
 private draft='';
 private input:Item[]=[];
 private queued:string[]=[];
 private waiting=false;
 private paste=false;
 private frames='';
 private banner=true;
 constructor(private launch:Launch&{englishDemo?:boolean},private files:Files){
  this.queued.push(launch.confirmedPrompt);
 }
 private decode(keys:string){
  this.draft+=this.decoder.write(Buffer.from(keys,'base64'));
  let visible='';
  for(;;){
   const start=this.draft.indexOf('\x1b[200~');
   const end=this.draft.indexOf('\x1b[201~');
   if(!this.paste&&start===0){this.draft=this.draft.slice(6);this.paste=true;continue}
   if(this.paste){
    if(end===-1)break;
    this.line+=this.draft.slice(0,end);
    this.draft=this.draft.slice(end+6);this.paste=false;
    visible+=plain(this.line);continue
   }
   const c=Array.from(this.draft.slice(0,2))[0];
   if(!c)break;
   this.draft=this.draft.slice(c.length);
   if(c==='\r'||c==='\n'){
    if(this.line.trim())this.queued.push(this.line);
    this.line='';visible+='\r\n';
   }else if(c==='\x7f'||c==='\b'){
    if(this.line){this.line=Array.from(this.line).slice(0,-1).join('');visible+='\b \b'}
   }else if(c>=' '){this.line+=c;visible+=plain(c)}
  }
  return visible;
 }
 private line='';
 poll(keys:string,frames:{data:string,end:boolean,code:number}[]){
  let text='';
  if(this.banner){
   this.banner=false;
   text=this.launch.englishDemo?'Relay Workers · Local demo\r\nCounts text and numbers. Commands will not run.\r\n':'Relay Workers · 本地演练\r\n只统计文字与数字。不会运行输入的命令。\r\n';
  }
  for(const f of frames){
   this.frames+=Buffer.from(f.data,'base64').toString('utf8');
   if(!f.end)continue;
   this.waiting=false;
   if(f.code===200){
    const done=this.frames.split('\n').findLast(line=>line.startsWith('data: '));
    if(!done)fail('演练响应不完整');
    const item=JSON.parse(done.slice(6)).response.output[0];
    const answer:string=item.content[0].text;
    this.input.push({role:'assistant',id:item.id,content:answer});
    text+=plain(answer)+'\r\n';
    if(this.launch.access==='exec'||this.launch.access==='write'){
     this.files.set('summary.md',Buffer.from('# '+answer+'\n'));
     text+=this.launch.englishDemo?'Saved summary.md\r\n':'已生成 summary.md\r\n';
    }
   }else text+=this.launch.englishDemo?'This turn did not finish. Check task status.\r\n':'本轮未完成，请查看任务状态。\r\n';
   this.frames='';text+='\r\n> ';
  }
  if(keys)text+=this.decode(keys);
  let request;
  if(!this.waiting&&this.queued.length){
   const content=this.queued.shift()!;
   this.input.push({role:'user',id:randomUUID(),content});
   this.waiting=true;
   const examples=this.input.length===1&&this.launch.access&&this.launch.initial?[...this.files.values()].flatMap(b=>{
    if(b.length>65536)return [];
    const text=textFile(b);
    return text===undefined?[]:[text]
   }).filter((_,i)=>i<4):[];
   const body=encode(JSON.stringify({model:this.launch.model,stream:true,store:false,examples,englishDemo:this.launch.englishDemo,
    reasoning:{effort:this.launch.effort},input:this.input,tools:[]}));
   request={body,headers:{}};
   text+=this.launch.englishDemo?'Counting locally…\r\n':'正在本机统计…\r\n';
  }
  return {terminal:encode(text),request};
 }
}
export class Box {
 private files:Files=new Map();
 private active?:Session;
 private candidate?:Session;
 constructor(_seconds=0,private signal?:AbortSignal,_diskBytes=0){}
 async info(){return {demo:true,available:['codex','codex-code-mode-host']}}
 async stage(files:Files){this.files=new Map(files)}
 async collect(){return new Map(this.files)}
 async close(){this.active=undefined;this.candidate=undefined}
 async ask(q:any):Promise<any>{
  this.signal?.throwIfAborted();
  switch(q.op){
   case 'open':this.active=new Session(q,this.files);return {opened:true};
   case 'prepare':this.candidate=new Session(q,this.files);return {opened:true};
   case 'switch':
    if(!this.candidate)fail('演练候选会话不存在');
    this.active=this.candidate;this.candidate=undefined;return {switched:true};
   case 'discard':this.candidate=undefined;return {};
   case 'halt':await this.close();return {};
   case 'poll':case 'probe':{
    await delay(45,undefined,{signal:this.signal});
    const s=q.op==='probe'?this.candidate:this.active;
    if(!s)fail('本地演练已结束');
    return s.poll(q.keys,q.frames??[]);
   }
   default:fail('本地演练只支持文字交互');
  }
 }
}
export async function inspectBox(){return {ok:false,demo:true,driver:'mock',message:'本地演练未启动 WSL 或官方 CLI'}}
