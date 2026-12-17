import type {Server} from 'node:http';
import {WebSocketServer,WebSocket} from 'ws';
import type {DeskSession} from '../application/delivery.js';
import {fail,reason} from '../core/errors.js';

export function terminalInput(view:DeskSession|undefined,q:any){
 if(!view?.keys||typeof q.input!=='string'||q.input.length>16384)fail('终端尚未连接或按键过长');
 view.assert(q.owner,q.generation);
 view.keys(Buffer.from(q.input));
}
export function terminalSize(view:DeskSession,q:any){
 view.assert(q.owner,q.generation);
 if(!Number.isInteger(q.rows)||!Number.isInteger(q.cols))fail('终端尺寸无效');
 view.rows=Math.max(10,Math.min(q.rows,200));view.cols=Math.max(30,Math.min(q.cols,400));
}

export function terminalSocket(server:Server,base:string,cookie:string,origin:()=>string,
  sessions:Map<string,DeskSession>,active:()=>boolean,touch:()=>void){
 const sockets=new WebSocketServer({noServer:true,perMessageDeflate:false,maxPayload:128*1024});
 const viewers=new Map<WebSocket,DeskSession>();
 server.on('upgrade',(req,socket,head)=>{
  const entry=base+'terminal/';
  const id=(req.url??'').slice(entry.length);
  const view=sessions.get(id);
  if(!origin()||'http://'+req.headers.host!==origin()||req.headers.origin!==origin()||
     !req.headers.cookie?.split(/;\s*/).includes('rw='+cookie)||!req.url?.startsWith(entry)||
     req.method!=='GET'||!view||!active()){
   socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');return;
  }
  sockets.handleUpgrade(req,socket,head,ws=>{
   viewers.set(ws,view);
   let cursor:number|undefined,awaiting:number|undefined,sequence=0;
   let alive=true;
   const current=()=>sessions.get(id)===view&&active()&&ws.readyState===WebSocket.OPEN;
   const send=(data:unknown)=>{
    if(!current()||ws.bufferedAmount>3*1024*1024)return ws.terminate();
    ws.send(JSON.stringify(data),error=>{if(error)ws.terminate()});
   };
   // One outstanding screen update per observer. The shared, bounded
   // ring detects gaps when a slow browser resumes.
   const push=(first=false)=>{
    if(cursor===undefined||awaiting!==undefined||!current())return;
    const page=view.screen.since(cursor);
    if(!first&&page.n===cursor)return;
    awaiting=page.n;
    send({op:'screen',live:true,...page});
   }
   const off=view.screen.subscribe(()=>push());
   const heartbeat=setInterval(()=>{
    if(!alive||!current())return ws.terminate();
    alive=false;ws.ping();
   },15000);
   heartbeat.unref();
   ws.on('pong',()=>{alive=true});
   ws.on('error',()=>ws.terminate());
   ws.on('close',()=>{clearInterval(heartbeat);off();viewers.delete(ws)});
   ws.on('message',(data,binary)=>{
    if(binary||!current())return ws.close(1008);
    try{
     const q=JSON.parse(data.toString());
     touch();
     if(q.op==='watch'&&cursor===undefined&&Number.isSafeInteger(q.after)&&q.after>=0){
      cursor=q.after;push(true);
     }else if(q.op==='seen'&&awaiting!==undefined&&q.n===awaiting){
      cursor=awaiting;awaiting=undefined;push();
     }else if(q.op==='resize'&&cursor!==undefined){
      terminalSize(view,q);
     }else if(q.op==='keys'&&cursor!==undefined&&q.seq===sequence+1){
      sequence=q.seq;
      terminalInput(view,q);
      send({op:'ack',seq:sequence});
     }else ws.close(1008);
    }catch(error){send({op:'error',error:reason(error)})}
   });
  });
 });
 const stop=(session?:DeskSession)=>{
  session?.screen.dispose();
  for(const [client,view] of viewers)if(!session||session===view)client.close(1000);
 };
 server.on('close',()=>{stop();sockets.close()});
 return stop;
}
