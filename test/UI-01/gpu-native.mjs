// A real CLI and both command routes. Use a synthetic probe and harmless
// character device in the test adapter only. No WSL or GPU is accessed.
import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {ptyFixture,until} from './pty-fixture.mjs'

test('模拟 GPU 探测后，真实 CLI 的原生与 MCP 命令均获得受限设备访问',{timeout:27000},async t=>{
 const script='test "$LD_LIBRARY_PATH" = /usr/lib/wsl/lib && head -c 1 /dev/full | wc -c | grep -qx 1 && printf GPU_COMMAND_OK'
 const calls=['exec_command('+JSON.stringify({cmd:script})+')','mcp__box__run('+JSON.stringify({command:script,seconds:8})+')']
  .map(cmd=>({type:'custom_tool_call',id:'ctc_'+randomUUID(),call_id:'call_'+randomUUID(),
   namespace:'functions',name:'exec',status:'completed',input:'text(await tools.'+cmd+')'}))
 const outputs=[]
 const f=await ptyFixture(t,false,async(n,answer,body)=>{
  if(n>1)outputs.push(JSON.stringify(body.input.find(x=>x.type==='custom_tool_call_output'&&x.call_id===calls[n-2].call_id)?.output))
  return calls[n-1]?answer('',calls[n-1]):answer('DONE')
 },[],1,undefined,{
  'bridge.py':code=>code.replace(/^GPU_REASON = .*$/m,"GPU_REASON = 'candidate'")
    .replace(/CUDA_PROBE = """[\s\S]*?"""/,'CUDA_PROBE = """print(\'[1, "NVIDIA GeForce RTX 5080", 16384, 4096]\')"""'),
  'command.py':code=>code.replaceAll('/dev/dxg','/dev/full')
 })
 const r=f.api.submitDesk({provider:'fixture',access:'exec',task:'Check simulated GPU only.',compute:{gpu_access:true}})
 f.track(r.id)
 const {page}=await f.open('GPU command')
 await page.click('#content [data-do=confirm]')
 await page.click('#submit')
 await until(()=>['answered','interrupted','failed'].includes(f.record().status),18000)
 const record=f.record()
 assert.equal(record.status,'answered',record.error)
 assert.equal(outputs.length,2)
 for(const output of outputs)assert.match(output,/GPU_COMMAND_OK/)
 assert.deepEqual(f.errors,[])
})
