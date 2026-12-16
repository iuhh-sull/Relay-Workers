// Bound each incoming JSON-RPC line independently. The SDK still parses and
// validates complete messages. A bad line must not close a healthy session.
import {PassThrough} from 'node:stream'
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js'

export function resilientStdio(maxBytes=8*1024*1024,input=process.stdin,output=process.stdout){
 const source=new PassThrough()
 const transport=new StdioServerTransport(source,output,{maxBufferSize:maxBytes+2})
 const start=transport.start.bind(transport),close=transport.close.bind(transport)
 let parts=[],length=0,discard=false
 function warn(){
  output.write(JSON.stringify({jsonrpc:'2.0',id:null,error:{code:-32600,message:'message_too_large',data:{max_bytes:maxBytes}}})+'\n')
 }
 function data(chunk){
  if(!Buffer.isBuffer(chunk))chunk=Buffer.from(chunk)
  for(let offset=0;offset<chunk.length;){
   const nl=chunk.indexOf(10,offset),end=nl===-1?chunk.length:nl
   if(!discard){
    const piece=chunk.subarray(offset,end)
    length+=piece.length
    if(length>maxBytes){discard=true;parts=[];warn()}
    else if(piece.length)parts.push(piece)
   }
   if(nl<0)break
   if(!discard&&length)source.write(Buffer.concat([...parts,Buffer.from('\n')],length+1))
   parts=[];length=0;discard=false;offset=nl+1
  }
 }
 function error(e){transport.onerror?.(e)}
 function end(){source.end()}
 transport.start=async()=>{
  await start()
  input.on('data',data)
  input.on('error',error)
  input.once('end',end)
 }
 transport.close=async()=>{
  input.off('data',data);input.off('error',error);input.off('end',end)
  parts=[];source.destroy()
  await close()
 }
 return transport
}
