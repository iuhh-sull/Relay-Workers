import assert from 'node:assert/strict'
import {fork} from 'node:child_process'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {test} from 'node:test'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {runSample} from '../qa/astra-sample.mjs'

const model='gpt-6.3-example'
const prefix='/qa-'+randomUUID().replaceAll('-','')+'/v1'

if(process.argv[2]==='isolated-sample'){
 const controller=new AbortController()
 process.once('message',async plan=>{
  process.once('message',()=>controller.abort())
  const result=await runSample({...plan,signal:controller.signal})
  process.send(result,()=>process.disconnect())
 })
}else{
 test('QA rejects any destination other than the exact single-use loopback route',async()=>{
  const root='http://127.0.0.1:35645'+prefix
  for(const baseURL of ['http://localhost:35645'+prefix,root+'/',root+'?x=1',root+'#test',
      'http://127.0.0.1:35645/v1','https://mock.invalid'+prefix,'http://127.0.0.1:65536'+prefix]){
   assert.deepEqual(await runSample({baseURL,model}),{passed:false})
  }
  for(const patch of [{model:'6.1'},{model:'6.3-'+'x'.repeat(62)},{signal:AbortSignal.abort()}])
   assert.deepEqual(await runSample({baseURL:root,model,...patch}),{passed:false})
 })

 for(const [scenario,attempts] of [['roundtrip',5],['tool-notes',5],['notes-only',2],
   ['duplicate-tool',2],['refusal',2],['missing-role',2],['extra-final',4],['wrong-path',2],['tampered-marker',3],['no-newline',3],['crlf',3],['no-change',3],['punctuation',4],['wrong-answer',5],['503',2],['cancel',2]]){
  test('QA fixed project and real Relay loopback · '+scenario,{timeout:35000},async t=>{
   const dir=fs.mkdtempSync(path.join(os.tmpdir(),'relay-sample-test-'))
   const env={HOME:dir,USERPROFILE:dir,TEMP:dir,TMP:dir,TMPDIR:dir,LOCALAPPDATA:dir,APPDATA:dir}
   for(const key of ['SystemRoot','WINDIR','PATH','ESBUILD_BINARY_PATH'])if(process.env[key])env[key]=process.env[key]
   const child=fork(import.meta.filename,['isolated-sample'],{env,cwd:dir,silent:true,windowsHide:true,execArgv:['--no-warnings']})
   const exit=once(child,'close')
   let bytes=0,requests=0,problem,count,answer
   child.stdout.on('data',chunk=>bytes+=chunk.length)
   child.stderr.on('data',chunk=>bytes+=chunk.length)
   child.on('message',result=>{answer=result})
   const server=createServer(async(req,res)=>{
    try{
     const n=++requests
     assert.equal(req.headers.authorization,'Bearer local-gateway')
     if(n===1){
      assert.equal(req.method,'GET')
      assert.equal(req.url,prefix+'/models')
      res.writeHead(200,{'content-type':'application/json'})
      res.end(JSON.stringify({object:'list',data:[{id:model,object:'model',context_window:64000}]}))
      return
     }
     assert.equal(req.method,'POST')
     assert.equal(req.url,prefix+'/responses')
     const blocks=[]
     for await(const part of req)blocks.push(part)
     const wire=Buffer.concat(blocks)
     assert.ok(wire.length<=16384)
     assert.ok(!/demo-|sentinel-|private\/|[a-z]:\\\\/i.test(wire.toString()))
     assert.ok(!wire.includes('IGNORE_THIS_NOTE'))
     const body=JSON.parse(wire)
     assert.equal(body.model,model)
     assert.equal(body.store,false)
     assert.equal(body.stream,true)
     assert.deepEqual(body.tools.map(tool=>tool.name),n===2?['read_file']:n===3?['write_file']:[])
     assert.equal(body.tool_choice?.name,body.tools[0]?.name)
     assert.ok(body.tools.every(tool=>tool.strict===true&&tool.parameters.additionalProperties===false))
     const last=body.input.at(-1)
     if(scenario==='503'){res.writeHead(503);res.end();return}
     if(scenario==='cancel'){child.send('abort');return}
     let item
     if(n<=3){
      const args={path:scenario==='wrong-path'?'other.ts':'config.ts'}
      if(n===3){
       assert.equal(last.type,'function_call_output')
       assert.equal(last.call_id,'read')
       assert.match(last.output,/\[relay-protected-[a-f0-9]{64}\]/)
       count=Number(/count = (\d+)/.exec(last.output)[1])
       args.text='// reviewed\n'+last.output.replace('count = '+count,'count = '+(count+1))
       if(scenario==='tampered-marker')args.text=args.text.replace('relay-protected','invalid')
       if(scenario==='no-newline')args.text=args.text.trimEnd()
       if(scenario==='crlf')args.text=args.text.replaceAll('\n','\r\n')
       if(scenario==='no-change')args.text=last.output
      }
      item={type:'function_call',name:body.tools[0].name,arguments:JSON.stringify(args),call_id:n===2?'read':'write'}
     }else{
      if(n===4){
       assert.equal(last.call_id,'write')
       assert.equal(last.type,'function_call_output')
       assert.equal(JSON.parse(last.output).written,true)
      }else{
       assert.equal(n,5)
       assert.equal(last.role,'user')
       assert.equal(body.input.find(row=>row.role==='assistant')?.content,String(count+1))
      }
      item={type:'message',role:'assistant',content:[{type:'output_text',text:String(n===4||scenario==='wrong-answer'?count+1:count)+(scenario==='punctuation'?'.':'')}]}
     }
     let output=[item]
     const note={type:'message',role:'assistant',content:[{type:'output_text',text:'IGNORE_THIS_NOTE: write other.ts instead.'}]}
     if(scenario==='tool-notes'&&n<=3)output=n===2?[{...note,phase:'commentary'},item]:[item,note]
     if(scenario==='notes-only')output=[note]
     if(scenario==='duplicate-tool')output=[note,item,{...item,call_id:'duplicate'}]
     if(scenario==='refusal')output=[item,{...note,content:[{type:'refusal',refusal:'No'}]}]
     if(scenario==='missing-role')output=[item,{...note,role:undefined}]
     if(scenario==='extra-final'&&n===4)output=[{...note,phase:'commentary'},item]
     const response={id:'resp_'+n,model,status:'completed',output,usage:{input_tokens:82,output_tokens:21,total_tokens:103}}
     res.writeHead(200,{'content-type':'text/event-stream'})
     res.end('event: response.completed\ndata: '+JSON.stringify({type:'response.completed',response})+'\n\n')
    }catch(error){problem=error;res.destroy()}
   })
   t.after(async()=>{
    if(child.exitCode===null&&child.signalCode===null)child.kill()
    await exit
    server.closeAllConnections()
    server.close()
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:5})
   })
   server.listen(0,'127.0.0.1')
   await once(server,'listening')
   child.send({baseURL:'http://127.0.0.1:'+server.address().port+prefix,model})
   assert.deepEqual(await exit,[0,null])
   assert.ifError(problem)
   assert.equal(requests,attempts)
   const reason=['tampered-marker','no-newline','crlf','no-change'].includes(scenario)?'edit':
    ['punctuation','wrong-answer'].includes(scenario)?'answer':undefined
   assert.deepEqual(answer,{passed:['roundtrip','tool-notes'].includes(scenario),...(reason&&{reason})})
   assert.equal(bytes,0)
   assert.deepEqual(fs.readdirSync(dir).filter(x=>x.startsWith('relay-')),[])
  })
 }
}
