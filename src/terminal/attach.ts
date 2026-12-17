import {StringDecoder} from 'node:string_decoder';
import {WebSocket} from 'ws';
import {fail,WorkerError} from '../core/errors.js';

// xterm on the desk already answers the PTY's cursor queries. Do not let a
// second physical terminal answer replayed queries or turn focus into input.
export class ConsoleOutput {
 private decoder=new StringDecoder('utf8');
 private tail='';
 decode(bytes:Buffer){
  const data=this.tail+this.decoder.write(bytes);
  this.tail=/\x1b(?:\[[0-?]*[ -/]*)?$/.exec(data)?.[0]??'';
  if(this.tail.length>256)this.tail='';
  return data.slice(0,data.length-this.tail.length)
   .replace(/\x1b\[(?:\??\d*n|[?>=]?\d*c|\?1004[hl]|[?>]?[\d;]*\$p|[\d;]*t)/g,'');
 }
}

export async function attachTerminal(id:string){
 const url=process.env.RELAY_ATTACH_URL??'',token=process.env.RELAY_ATTACH_TOKEN??'';
 delete process.env.RELAY_ATTACH_URL;
 delete process.env.RELAY_ATTACH_TOKEN;
 const target=/^ws:\/\/127\.0\.0\.1:\d{1,5}\/w\/[0-9a-f-]{36}\/terminal\/([0-9a-f-]{36})$/.exec(url);
 if(!target||target[1]!==id||
    !/^[a-f0-9]{64}$/.test(token))fail('请从工作台接管当前终端');
 const input=process.stdin,output=process.stdout;
 if(!input.isTTY||!output.isTTY)fail('需要可交互的本地终端');
 const ws=new WebSocket(url,{headers:{authorization:'Bearer '+token},handshakeTimeout:6000,
  perMessageDeflate:false,maxPayload:4*1024*1024,followRedirects:false});
 const decoder=new ConsoleOutput();
 let ready=false,seq=0,waiting=false,buffer='',last=Date.now(),closing=false,failed=false;
 const send=(value:unknown)=>{if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify(value))};
 const resize=()=>send({op:'resize',cols:output.columns||102,rows:output.rows||34});
 const leave=()=>{closing=true;ws.close(1000)};
 const abort=()=>{failed=true;ws.terminate()};
 const flush=()=>{
  if(!buffer||waiting||closing)return;
  let count=Math.min(buffer.length,8192);
  if(count<buffer.length&&/[\uD800-\uDBFF]/.test(buffer[count-1]))count--;
  waiting=true;
  send({op:'keys',seq:++seq,input:buffer.slice(0,count)});
  buffer=buffer.slice(count);
 };
 const keys=(text:string)=>{
  // Ctrl+] detaches the viewer. Ctrl+C, Esc, slash commands and bracketed
  // paste still go to the running CLI, including while a reply is streaming.
  if(text==='\x1d')return leave();
  if(buffer.length+text.length>65536)return abort();
  buffer+=text;
  flush();
 };
 const heartbeat=setInterval(()=>{
  if(Date.now()-last>13000)return abort();
  if(ready)send({op:'renew'});
 },5000);
 const oldTitle=process.title;
 try{
  await new Promise<void>(resolve=>{
   ws.on('error',abort);
   ws.on('close',code=>{failed ||= !closing&&code!==1000;resolve()});
   ws.on('open',()=>send({op:'watch',after:0}));
   ws.on('message',raw=>{
    try{
     const packet=JSON.parse(raw.toString());
     if(packet.op==='renewed'){last=Date.now();return}
     if(packet.op==='ack'&&waiting&&packet.seq===seq){waiting=false;flush();return}
     if(packet.op!=='screen'||!packet.live||!Number.isSafeInteger(packet.n))return abort();
     if(!ready){
      ready=true;
      process.title='Codex CLI · Relay Workers · Ctrl+]';
      input.setRawMode(true);
      input.setEncoding('utf8');
      input.on('data',keys).once('end',leave);
      output.on('resize',resize);
      process.once('SIGTERM',leave).once('SIGHUP',leave);
      output.write('\x1b[?1049h\x1b[H\x1b[2J');
      resize();
     }
     const data=(packet.gap?'\x1b[0m\x1b[H\x1b[2J':'')+packet.items.map((item:{data:string})=>
      decoder.decode(Buffer.from(item.data,'base64'))).join('');
     output.write(data,()=>send({op:'seen',n:packet.n}));
    }catch{abort()}
   });
  });
 }finally{
  clearInterval(heartbeat);
  if(ready){
   process.off('SIGTERM',leave).off('SIGHUP',leave);
   output.off('resize',resize);
   input.off('data',keys).off('end',leave);
   input.pause();
   input.setRawMode(false);
   output.write('\x1b[0m\x1b[?2004l\x1b[?1049l\x1b[?25h');
   process.title=oldTitle;
  }
 }
 if(failed||!ready)throw new WorkerError('本地终端连接已断开，请在工作台重新接管');
}
