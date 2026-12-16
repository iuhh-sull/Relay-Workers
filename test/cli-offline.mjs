// No remote endpoints, keys, keyboard input, user context or live jobs.
// Smoke-test the packaged Linux client and its code-mode host against a synthetic SSE fixture.
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
const script=resolve(process.env.RELAY_TEST_PLUGIN||'dist/relay-workers','sandbox/launch.sh')
 .replaceAll('\\','/').replace(/^([A-Z]):/i,(_,s)=>'/mnt/'+s.toLowerCase());
const worker=spawn('wsl.exe',['--exec','/bin/bash',script,randomUUID(),'45'],{windowsHide:true,stdio:['pipe','pipe','ignore']});
const reader=createInterface({input:worker.stdout})[Symbol.asyncIterator]();
const send=obj=>worker.stdin.write(JSON.stringify(obj)+'\n');
const decode=raw=>Buffer.from(raw,'base64').toString();
let seen=0;
const command="python3 -I -B -c 'from pathlib import Path; p=Path(\"proof.txt\");p.write_text(str(6*7)+\"\\n\"); print(p.read_text());assert p.read_bytes()==b\"42\\n\"'";
function fixture(request){
 const body=JSON.parse(decode(request.body));seen++;
 assert.equal(body.stream,true);assert.equal(body.model,'gpt-6.3-astra');
 assert.ok(Array.isArray(body.input));
 const out=seen===1?{type:'custom_tool_call',id:'ct_1',call_id:'call_1',status:'completed',name:'exec',namespace:'functions',input:'text(await tools.mcp__box__run('+JSON.stringify({command,seconds:20})+'))'}:
 {type:'message',id:'msg_1',status:'completed',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'fixture finished',annotations:[]}]};
 const rsp={object:'response',id:'resp_'+seen,model:body.model,created_at:Math.floor(Date.now()/1000),status:'in_progress',output:[]};
 const events=[{type:'response.created',response:rsp},{type:'response.output_item.added',output_index:0,item:{...out,status:'in_progress'}},
 {type:'response.output_item.done',output_index:0,item:out},
 {type:'response.completed',response:{...rsp,status:'completed',output:[out],usage:{input_tokens:10,output_tokens:12,total_tokens:22}}}];
 return {code:200,data:Buffer.from(events.map((e,i)=>'event: '+e.type+'\ndata: '+JSON.stringify({...e,sequence_number:i})+'\n\n').join('')).toString('base64')}
}
let frames=[];
async function ask(q){
 send({...q,frames:frames.splice(0,1)});
 for(;;){
  const line=await reader.next();
  assert.ok(!line.done,'closed');
  const r=JSON.parse(line.value);if(r.request){
   const b=Buffer.from(fixture(r.request).data,'base64'),split=b.indexOf('\n\n')+2;
   frames.push({code:200,data:b.subarray(0,split).toString('base64'),end:false},{code:200,data:b.subarray(split).toString('base64'),end:true})
  }
  assert.ok(!r.error,'sandbox command failed');return r
 }
}
let screen='';let halted=false;
try{
 const h=await ask({op:'info'});assert.ok(h.clean&&h.loopback_only&&h.available.includes('codex-code-mode-host'));
 await ask({op:'open',model:'gpt-6.3-astra',access:'exec',effort:'low',confirmedPrompt:'Offline fixture, use box to write proof.txt.'});
 const end=Date.now()+21000;const events=[];
 while(Date.now()<end&&seen<2){
  const r=await ask({op:'poll',rows:34,cols:102});
  events.push(...(r.events||[]));
  screen=(screen+decode(r.terminal)).slice(-12000);halted=screen.includes('Action Required')
  if(halted&&Date.now()>end-12500)break;
  if(r.finished)break;
 }
 if(!events.length)console.log('offline display',screen.replace(/\x1b\].*?(?:\x07|\x1b\\)/g,'').replace(/\x1b\[[0-9;?]*[A-Za-z]/g,'').replaceAll(/[\x00-\x1f]/g,'').replace(/ +/g,' ').slice(-780));
 console.log('requests',seen,'events',events.map(e=>[e.tool,e.state,e.code]));
 assert.ok(events.some(e=>e.tool==='run'&&e.state==='finished'&&e.code===0),'missing successful box command');
 assert.equal(decode((await ask({op:'get',name:'proof.txt'})).data),'42\n');
 console.log('offline CLI / box / proof.txt / 42+LF passed')
}finally{worker.stdin.end()}
