import {randomBytes} from 'node:crypto';
import {CapabilityDenied} from './denial.js';
import {execOptions} from './code-mode.js';
import {registerProgram} from './dynamic-code.js';
import {codeToolNames,type LiveTools} from './toolset.js';

// This process runs under the same Landlock and seccomp restrictions as a
// native shell command. Model code never executes in the privileged relay or
// in the CLI's code host. The private pipe carries requests back to the host,
// where the existing per-step authorization and tool implementations run.
const runner=String.raw`
const readline=require('node:readline');
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
let next=0,started=false,completed,inFlight=0;
const waiting=new Map(),outgoing=[];
// Avoid sending an entire map of requests through one bounded PTY read.
function flush(){
 while(outgoing.length&&inFlight<8){
  inFlight++;
  process.stdout.write('\nRELAY_PACKET '+outgoing.shift()+'\n');
 }
}
function send(v,finish=false){process.stdout.write('\nRELAY_PACKET '+JSON.stringify(v)+'\n',finish?()=>process.exit(0):undefined)}
function complete(v){completed=v;if(waiting.size===0)send(v,true)}
const lines=readline.createInterface({input:process.stdin,crlfDelay:Infinity});
lines.on('line',async line=>{
 let v;try{v=JSON.parse(line)}catch{return}
 if(!started){
  started=true;
  const names=new Set(v.catalog.map(tool=>tool.name));
  const tools=new Proxy({}, {ownKeys(){return [...names]},getOwnPropertyDescriptor(_target,name){
   return names.has(name)?{configurable:true,enumerable:true}:undefined
  },get(_target,name){
   if(typeof name!=='string'||!names.has(name))return undefined;
   return args=>new Promise((resolve,reject)=>{
    if(next>=500)throw Error('Tool limit reached (500). Prior calls may have completed.');
    const id=++next;
    const packet=JSON.stringify({type:'call',id,name,args});
    if(Buffer.byteLength(packet)>64000)throw Error('Step too large. Send smaller arguments. Earlier steps may have run.');
    waiting.set(id,{resolve,reject});
    outgoing.push(packet);flush();
   });
  }});
  const text=value=>send({type:'text',value});
  const image=value=>send({type:'image',value});
  const audio=value=>send({type:'audio',value});
  const generatedImage=value=>send({type:'generatedImage',value});
  const notify=value=>send({type:'notify',value});
  const yield_control=()=>send({type:'yield'});
  const state=v.state&&typeof v.state==='object'?v.state:{};
  const store=(key,value)=>{Object.defineProperty(state,key,{value,enumerable:true,configurable:true,writable:true})};
  const load=key=>Object.hasOwn(state,key)?state[key]:undefined;
  const stop=Symbol('exit');
  const exit=()=>{throw stop};
  try{
   await new AsyncFunction('tools','text','image','audio','generatedImage','notify','yield_control','store','load','exit','ALL_TOOLS',v.source)
    (tools,text,image,audio,generatedImage,notify,yield_control,store,load,exit,v.catalog);
   complete({type:'done',state});
  }catch(error){if(error===stop)complete({type:'done',state});else complete({type:'error',state,message:String(error&&error.stack||error)})}
  return;
 }
 const pending=waiting.get(v.id);if(!pending)return;
 waiting.delete(v.id);inFlight--;flush();
 v.error?pending.reject(new Error(v.error)):pending.resolve(v.value);
 if(completed&&waiting.size===0)send(completed,true);
});
send({type:'ready'});
`;

export function nativeProgram<T extends {input:string}>(item:T,live:LiveTools,webDeclared:boolean,
  command:(input:{cmd:string,yield_time_ms:number,tty:boolean})=>{args:object,permits:any[]}){
 if(!live.dynamicSteps||!live.nativeExec||live.structured||live.available.run!=='allow'||live.choice.run!=='allow'||
    !live.ready||!live.installed||!live.connected||!live.declared.includes('run'))
  throw new CapabilityDenied('format','expression','arguments','functions.exec');
 const source=item.input,options=execOptions(source);
 if(typeof source!=='string'||Buffer.byteLength(source)>131072)
  throw new CapabilityDenied('format','format','arguments','functions.exec');
 const names=codeToolNames(live,webDeclared),ticket=randomBytes(16).toString('hex');
 const descriptions:Record<string,string>={
  exec_command:'Run a command in the isolated workspace and return its output or a session ID.',
  write_stdin:'Write to or poll a running command session.',
  apply_patch:'Apply a patch to files in the isolated workspace.',
  view_image:'View an image in the isolated workspace.',
  web__run:'Search or open public web resources when authorized.',
  mcp__box__list_files:'List files in the isolated workspace.',
  mcp__box__read_file:'Read a text file in the isolated workspace.',
  mcp__box__write_file:'Write a text file in the isolated workspace.',
  mcp__box__edit_file:'Replace text in a file in the isolated workspace.',
  mcp__box__apply_patch:'Apply a patch to files in the isolated workspace.',
  mcp__box__view_image:'View an image in the isolated workspace.',
  mcp__box__run:'Run a command in the isolated workspace.'
 };
 const catalog=names.map(name=>({name,description:descriptions[name]??'Authorized Relay tool.'}));
 const cmd='stty raw -echo; node -e '+"'"+runner.replaceAll("'","'\\''")+"'";
 const start=command({cmd,yield_time_ms:50,tty:true});
 // All values from the child are data. The only tool dispatch occurs after
 // relay_step validates the current grant, name, argument and call sequence.
 const input=options+`// relay-native-program-v1
const start=await tools.exec_command(${JSON.stringify(start.args)});
if(!start.session_id)throw Error('隔离 JavaScript 进程未启动: '+start.output);
const session_id=start.session_id;
let buffer='',seq=0,done=false,started=false,output=start.output||'';
const replies=[],queue=[],active=new Set(),terminals=new Set();
let exclusive=false,wake;
const stateKey='relay-native-program-state';
const state=typeof load==='function'?load(stateKey):{};
const exchange=chars=>tools.write_stdin({session_id,chars,yield_time_ms:250,max_output_tokens:262144});
async function execute(packet,sequence){
 let value,error;
 try{
  const request=JSON.stringify({ticket:${JSON.stringify(ticket)},seq:sequence,name:packet.name,args:packet.args});
  const r=await tools.mcp__box__relay_step({request});
  if(r.isError)throw Error(r.content[0].text);
  const reply=JSON.parse(r.content[0].text);
  if(reply.error)throw Error(reply.error);
  if(reply.name==='write_stdin'&&reply.args.session_id===session_id)throw Error('Internal terminal is reserved.');
  value=await tools[reply.name](reply.args);
  if(packet.name==='view_image'){
   const block=value.content?.[0];
   if(block?.type!=='image')throw Error(block?.text||'Image unavailable');
   value={image_url:'data:'+block.mimeType+';base64,'+block.data};
  }
 }catch(e){error=String(e&&e.message||e)}
 replies.push({id:packet.id,value,error});
}
function schedule(){
 while(queue.length&&!exclusive&&active.size<8){
  const {packet,sequence}=queue[0];
  const terminal=packet.name==='write_stdin'?packet.args?.session_id:undefined;
  const parallel=terminal!==undefined||['exec_command','mcp__box__read_file','mcp__box__list_files','mcp__box__view_image','view_image'].includes(packet.name);
  if(!parallel&&active.size||terminals.has(terminal))break;
  queue.shift();
  exclusive=!parallel;
  if(terminal!==undefined)terminals.add(terminal);
  active.add(sequence);
  execute(packet,sequence).finally(()=>{
   active.delete(sequence);
   if(terminal!==undefined)terminals.delete(terminal);
   if(!parallel)exclusive=false;
   schedule();
   if(wake)wake();
  });
 }
}
while(!done){
 buffer+=output;
 let end;
 while((end=buffer.indexOf('\\n'))>=0){
  const line=buffer.slice(0,end).replace(/\\r$/,'');buffer=buffer.slice(end+1);
  if(!line.startsWith('RELAY_PACKET '))continue;
  let packet;try{packet=JSON.parse(line.slice(13))}catch{continue}
  if(packet.type==='ready'&&!started){
   started=true;const r=await exchange(JSON.stringify({source:${JSON.stringify(source)},catalog:${JSON.stringify(catalog)},state})+'\\n');output=r.output||'';break;
  }
  if(packet.type==='text'){text(packet.value);continue}
  if(packet.type==='image'){image(packet.value);continue}
  if(packet.type==='audio'){audio(packet.value);continue}
  if(packet.type==='generatedImage'){generatedImage(packet.value);continue}
  if(packet.type==='notify'){if(typeof notify==='function')notify(packet.value);else text(packet.value);continue}
  if(packet.type==='yield'){if(typeof yield_control==='function')yield_control();continue}
  if(packet.type==='error'||packet.type==='done'){
   if(typeof store==='function')store(stateKey,packet.state);
   if(packet.type==='error')throw Error(packet.message);
   done=true;break
  }
  if(packet.type==='call'){
   if(++seq>500)throw Error('Tool limit reached');
   queue.push({packet,sequence:seq});
  }
 }
 if(done)break;
 if(end>=0)continue;
 schedule();
 // Empty stdin polls have a five-second floor in unified_exec. Wake promptly
 // for replies, and use a blank protocol line only to collect new child data.
 if(active.size&&!replies.length)await new Promise(resolve=>{
  const timer=setTimeout(()=>{wake=undefined;resolve()},500);
  wake=()=>{clearTimeout(timer);wake=undefined;resolve()};
 });
 const chars=replies.splice(0,8).map(value=>JSON.stringify(value)).join('\\n')+'\\n';
 const r=await exchange(chars);
 output=r.output||'';
 if(!r.session_id&&!output)throw Error('隔离 JavaScript 进程提前退出');
}
`;
 const checked=registerProgram({...item,input},{source,input,ticket,names,version:live.version});
 return {item:checked,permits:start.permits.map(permit=>({...permit,internal:true}))};
}
