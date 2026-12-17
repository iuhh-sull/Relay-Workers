import {testTemp} from './temp.mjs'
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {inspectPayload,publicAnswer,titleOnly,titleRequest,outboundPayload,hasCredential,publicSearchArguments} from '../src/privacy.ts';
import {build} from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
const key='fixture-'+randomUUID(),fake='sk-'+'X'.repeat(34),profile='D:\\Users\\FixtureOnly';
const tool=output=>({input:[{type:'custom_tool_call_output',output}]});
const scan=(v,web=true)=>inspectPayload(v,web,key,profile);
const article='https://example.org/task-management-discussion — author@example.org / C:\\Users\\Sample\\docs / print(42)';
test('public link containing a key-like substring and example path remain intact',()=>{
 const req=tool(article);
 assert.ok(/sk-[a-z0-9_-]{18,}/i.test(article));
 assert.deepEqual(scan(req),{blocked:false,findings:[]});
 assert.equal(req.input[0].output,article);
 assert.equal(publicAnswer(article,key),article)
});
test('a quoted public document stays readable over subsequent rounds',()=>{
 const v={input:[{type:'message',role:'assistant',content:[{type:'output_text',text:article+' '+fake}]}]};
 const result=scan(v);
 assert.equal(result.blocked,false);
 assert.deepEqual(result.findings,[]);
 assert.equal(v.input[0].content[0].text,article+' '+fake);
 assert.ok(scan({input:[{role:'user',content:article}]}).blocked);
 assert.ok(scan({input:[{role:'assistant',content:profile}]}).blocked);
 assert.ok(scan({input:[{role:'assistant',content:article}]},false).blocked)
});
test('retain public examples verbatim with no bundle or local tools',()=>{
 const text='before '+fake+' after -----BEGIN '+'PRIVATE KEY-----';
 const req=tool(text);
 assert.deepEqual(scan(req),{blocked:false,findings:[]});
 assert.equal(req.input[0].output,text);
 assert.equal(publicAnswer(text,key,true),text);
 assert.ok(scan(tool(text),false).blocked)
});
test('local and real secret boundary stays intact across all requests',()=>{
 for(const v of [tool(key),tool(profile+'\\docs'),{input:[{role:'user',content:fake}]},{input:[],client_metadata:{authorization:'fixture-only'}},{input:[{encrypted_content:key}]}]){
  const r=scan(v);assert.ok(r.blocked);assert.ok(!JSON.stringify(r).includes(key))
 }
 assert.ok(scan(tool(fake),false).blocked);
 assert.ok(scan(tool(article),false).blocked)
});
test('opaque response identifiers remain byte-identical',()=>{
 const x={input:[{type:'reasoning',encrypted_content:'opaque-'+fake,id:'rs_example'}]};
 const copy=structuredClone(x);
 assert.ok(!scan(x).blocked);assert.deepEqual(copy,x)
});
test('automatic title is separate from a user-requested title',()=>{
 assert.equal(titleRequest({text:{format:{schema:{properties:{title:{type:'string'}}}}}}),true);
 assert.ok(titleOnly('{"title":"Test"}',{},'Research a public interface'));
 assert.ok(titleOnly('{"title":"Test"}',{},'公开研究，提供标题、链接、结论和局限'));
 assert.equal(titleOnly(undefined,{},'UX'),false);
 assert.equal(titleOnly('{"title":"Test"}',{},'请写一个标题'),false);
 assert.equal(titleOnly('{"title":"Test","details":"ok"}',{},'Research UX'),false)
});
test('relay: public content is forwarded, title suppressed, next error preserves prior result',async()=>{
 const folder=testTemp('privacy-');
 const entry=path.join(folder,'fixture.mjs');
 fs.copyFileSync('test/fixtures/profiles.json',path.join(folder,'profiles.json'));
 await build({stdin:{contents:"export * from './src/relay.ts'; export {MemoryCircuits} from './src/transport/circuit.ts'; export {closeStorage} from './src/state.ts';",resolveDir:process.cwd()},outfile:entry,bundle:true,platform:'node',format:'esm'});
 const prev=process.env.LOCALAPPDATA,original=globalThis.fetch;
 process.env.LOCALAPPDATA=folder;
 try{
  const {interactiveRelay,MemoryCircuits}=await import(pathToFileURL(entry));
  const id=randomUUID(),dir=path.join(folder,'CodexWorkersV2','jobs',id);
  fs.mkdirSync(dir,{recursive:true});
  const r={id,provider:'xingchi',model:'fixture',activity:[],status:'running',meter:{turns:0,used:0,tools:0},job:{network:'public-search',classification:'public',workspace:'text',tools:['research'],task:'Research UX'}};
  let now=1000;
  const previews=[];
  const clock={circuits:new MemoryCircuits(),now:()=>now,sleep:async ms=>{now+=ms},random:()=>0};
  const send=interactiveRelay(r,{apiKey:key,baseURL:'https://example.invalid'},new AbortController().signal,{clock,preview:s=>previews.push(s)});
  const req=x=>({headers:{},body:Buffer.from(JSON.stringify({model:r.model,stream:true,...x})).toString('base64')});
  let received=0;
  globalThis.fetch=async (_,options)=>{
    const payload=JSON.parse(options.body.toString());received++;
    if(received===3)throw new TypeError('never log '+key);
    if(received===2)assert.equal(payload.input[0].output,article+' '+fake);
    const text=received===1?'{"title":"Test"}':article;
    const ev={type:'response.completed',response:{output:[{type:'message',content:[{text}]}],usage:{total_tokens:5}}};
    return new Response('data: '+JSON.stringify(ev)+'\n\n')
  };
  await send(req(tool(article)));assert.equal(r.summary,undefined);
  await send(req(tool(article+' '+fake)));assert.equal(r.summary,article);
  r.status='answered';r.reply=1;r.result={answer:r.summary};
  await assert.rejects(send(req(tool(key))),/未发送/);assert.equal(received,2);
  await send(req(tool('more')));
  assert.equal(received,4);
  assert.equal(r.meter.retries,1);
  assert.equal(r.summary,article);
  assert.equal(r.previous.result.answer,article);assert.equal(r.meter.turns,2);
  const frames=[];
  const delta='data: '+JSON.stringify({type:'response.output_text.delta',delta:'已到断点'})+'\r\n\r\n';
  const bytes=Buffer.from(delta);
  globalThis.fetch=async()=>new Response(new ReadableStream({start(c){
   c.enqueue(bytes.subarray(0,bytes.length-7));c.enqueue(bytes.subarray(bytes.length-7));c.close()
  }}));
  await assert.rejects(send(req(tool(article)),s=>frames.push(s)),e=>e.partial==='已到断点'&&/未收到完成事件/.test(e.message));
  assert.ok(previews.includes('已到断点'));
  assert.ok(frames.every(s=>s.startsWith(': ')&&!s.includes('已到断点')));
  assert.equal(r.meter.retries,6);
  assert.equal(r.meter.attempts,10);
  assert.equal(r.previous.result.answer,article);
  const events=fs.readFileSync(path.join(dir,'events.jsonl'),'utf8');
  for(const item of [fake,key,article])assert.ok(!events.includes(item))
 }finally{
  globalThis.fetch=original;
  (await import(pathToFileURL(entry))).closeStorage();
  fs.rmSync(folder,{recursive:true,force:true});
  if(prev)process.env.LOCALAPPDATA=prev;else delete process.env.LOCALAPPDATA
 }
});

test('只省略风险工具结果，保留相邻回执和普通内容，不修改文件',()=>{
 const make=(call_id,output)=>({type:'custom_tool_call_output',call_id,output});
 const sample={input:[make('a','合计为 37'),make('b','本次作者 sample@example.org\n通过 38 项'),
  make('c','password=synthetic-value'),make('d',key),make('e',{body:profile+'/sample.txt'}),make('f','测试通过 24 项')]};
 const req=structuredClone(sample);
 const result=outboundPayload(req,false,key,profile);
 assert.equal(result.blocked,false);
 assert.equal(result.findings.length,4);
 assert.ok(result.findings.some(f=>f.action==='已局部遮蔽'));
 assert.equal(result.findings.filter(f=>f.action==='已省略本项').length,3);
 assert.deepEqual(req.input.map(v=>v.call_id),['a','b','c','d','e','f']);
 assert.deepEqual(req.input[0],sample.input[0]);assert.deepEqual(req.input[5],sample.input[5]);
 assert.match(req.input[1].output,/通过 38 项/);
 const wire=JSON.stringify({req,result});
 for(const raw of ['sample@example.org','synthetic-value',key,'FixtureOnly'])assert.ok(!wire.includes(raw));
 assert.equal(sample.input[3].output,key);
 assert.deepEqual(outboundPayload(req,false,key,profile),{blocked:false,findings:[]});
 assert.equal(outboundPayload({input:[...req.input,{role:'user',content:key}]},false,key,profile).blocked,true);
 assert.equal(outboundPayload(tool(key),true,key,profile).blocked,true);
});

test('允许公开资料和类型声明，检索目标排除本地及私有地址，不做联网探测',()=>{
 for(const q of ['介绍 exec_command、搜索与本地文件权限','https://example.org/cli/search?mode=public',
   'https://[2606:4700:4700::1111]/','TypeScript interface Model { password: string; apiKey: string }']){
  assert.equal(publicSearchArguments({search_query:[{q}]}),true,q);
 }
 for(const q of ['file:///work/file.csv','/work/sample.csv','http://localhost:8443','http://localhost./',
  'http://demo.internal','https://private.local','http://[::1]/','http://[fd11::1]/a','http://[::ffff:127.0.0.1]/',
  'http://192.168.22.1','http://10.0.1.2/hello','https://user:pwd@example.org','https://server/doc']){
  assert.equal(publicSearchArguments({open:[{url:q}]}),false,q);
 }
 for(const s of ['password=string','password: "string"','password: actual-value','const apiKey = "fake"','password=demo-value'])
  assert.equal(hasCredential(s),true,s);
});

test('已选副本里的本地测试常量和空配置正常通过，真实赋值、私有路径与检索目标仍受检查',()=>{
 const text='password = ""\napi_key = os.getenv("API_KEY")\nconst secret = process.env.APP_SECRET;\npassword = [redacted]\nsk_sort_order = 2\nurl = "http://localhost:3000"'
 assert.equal(hasCredential(text),false)
 assert.equal(scan(tool(text),false).blocked,false)
 assert.equal(publicSearchArguments({open:[{url:'http://localhost:3000'}]}),false)
 for(const raw of ['api_key = os.getenv("VAR","literal")','secret = process.env.KEY || "literal"','password = "" + "literal"',
  'sk_live_abcdefgh','password = "example"', 'api_key=literal','secret=literal','http://localhost:3000/private','http://192.168.0.8','http://user:pass@localhost:3000']){
  assert.equal(scan(tool(text+'\n'+raw),false).blocked,true,raw)
 }
})

test('拦截位置不带原文，代码许可证与普通雪花编号通过，身份数据可选择在副本中遮蔽',async()=>{
 const {copyFinding,maskCopyIdentity}=await import('../src/privacy.ts')
 const text='// Copyright 2026 Example <mail@example.org>\nconst snowflake = 123456789012345678n;\napi_key = os.environ["API_KEY"]\n'
 assert.equal(copyFinding(text),undefined)
 assert.equal(scan(tool(text),false).blocked,false)
 const secret=copyFinding(text+'  password = "synthetic-value"')
 assert.deepEqual(secret,{kind:'凭据格式',line:4,column:3})
 const privateLine='号码 13800001111 信箱 sample@example.org'
 assert.equal(copyFinding(privateLine)?.kind,'身份信息')
 assert.equal(copyFinding(privateLine,true),undefined)
 assert.equal(copyFinding(privateLine+'\n  password = "synthetic-value"',true)?.kind,'凭据格式')
 assert.doesNotMatch(maskCopyIdentity(privateLine),/138|sample/)
 const req={input:[{type:'function_call_output',call_id:'isolated',output:text+'  password = "synthetic-value"'}]}
 const report=outboundPayload(req,false,key)
 assert.equal(report.findings[0].line,4)
 assert.equal(report.findings[0].column,3)
 assert.doesNotMatch(JSON.stringify([req,report]),/synthetic-value/)
})

test('开发副本和测试日志保留回环路径与脱敏占位符，检索依然不能访问回环',async()=>{
 const {copyFinding}=await import('../src/privacy.ts')
 for(const url of ['http://127.0.0.1:3000/api/health','http://localhost:8000/v1/users/42','https://[::1]:8443/healthz']){
  const text='const route = "'+url+'";\npassword = [redacted]\npassword = "[redacted]" // fixture\nGET '+url+' 200 OK'
  assert.equal(copyFinding(text),undefined)
  assert.equal(publicSearchArguments({open:[{url}]}),false)
  const req={input:[{type:'function_call_output',call_id:'test',output:text}]}
  assert.deepEqual(outboundPayload(req,false,key),{blocked:false,findings:[]})
  assert.equal(req.input[0].output,text)
  assert.equal(scan(tool({password:'[redacted]',message:text}),false).blocked,false)
 }
 for(const bad of ['http://127.0.0.1:3000/api/health?access_token=abc','http://127.0.0.1:3000/api/health#token',
    'http://user:pass@localhost/api/health','http://10.0.0.2/api/health', 'http://localhost:3000/secret/key',
    'password = [redacted] + "not-empty"','password = [redacted]; api_key="not-empty"']){
  assert.ok(copyFinding(bad),bad)
  assert.equal(scan(tool(bad),false).blocked,true,bad)
 }
})

test('CLI 嵌套读文件回执按原始代码检查，脱敏提示对应源码行列',()=>{
 const wrap=text=>({input:[{type:'function_call_output',call_id:'read',output:[{type:'input_text',text:JSON.stringify({
  content:[{type:'text',text:JSON.stringify(text)}]})}]}]})
 const ok='port = "http://127.0.0.1:3000/api/health"\npassword = ""  # password = [redacted]\n'
 const req=wrap(ok)
 assert.deepEqual(outboundPayload(req,false,key),{blocked:false,findings:[]})
 assert.deepEqual(req,wrap(ok))
 for(const bad of ['  password = "synthetic-value"','  http://10.0.0.7/api/health','  /home/example/hidden']){
  const item=wrap(ok+bad)
  const {findings}=outboundPayload(item,false,key)
  assert.equal(findings[0].line,3)
  assert.equal(findings[0].column,3)
  assert.equal(findings[0].action,'已局部遮蔽')
  const receipt=JSON.parse(item.input[0].output[0].text)
  assert.equal(JSON.parse(receipt.content[0].text),ok+'[本机已遮蔽敏感内容]')
  assert.doesNotMatch(JSON.stringify(item),/synthetic-value|10\.0|hidden/)
 }
})

test('源码语义只豁免 Blender 矩阵、npm 包对象和无字面凭据的引用，工具原文不变',async()=>{
 const {copyFinding,maskCopyIdentity}=await import('../src/privacy.ts')
 const {outputFiles}=await build({entryPoints:['src/permissions/material.ts'],write:false,bundle:true,platform:'node',format:'esm'})
 const {checkCopyText,checkText,CopyTextError}=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].contents).toString('base64'))
 const py='import bpy\npoint = ob.matrix_world@a.co\nrot = sc@Matrix.Translation((1, 2, 3))\nreturn ground.matrix_world@v.co\n'
 const npm='  "cookie": {\n    "version": "0.7.2",\n    "resolved": "https://registry.npmjs.org/cookie/-/cookie-0.7.2.tgz"\n  }'
 const js=[
  'const client = {apiKey: env.XXX, nested: {apiKey: this.config.apiKey}};',
  'const headers = {Authorization: `Bearer ${this.options.apiKey}`};',
  'const password = Buffer.from(payload.password, "utf8");',
  'const testEnv = {API_KEY: \'synthetic-key\'};'
 ].join('\n')
 for(const [file,source] of [['src/valley.py',py],['app-private/package-lock.json',npm],['src/client.ts',js]]){
  assert.equal(checkCopyText(source,file),source)
  assert.equal(copyFinding(source),undefined)
  assert.equal(maskCopyIdentity(source),source)
  for(const output of [source,JSON.stringify({content:[{type:'text',text:JSON.stringify(source)}]}),
   JSON.stringify({exit_code:0,output:source})]){
   const req={input:[{type:'custom_tool_call_output',call_id:'raw',output}]}
   assert.deepEqual(outboundPayload(req,false,key),{blocked:false,findings:[]})
   assert.equal(req.input[0].output,output)
  }
 }
 assert.equal(checkCopyText('"cookie": {','app-private/package-lock.json'),'"cookie": {')
 assert.throws(()=>checkCopyText('"cookie": {"sid":"private-data"}','config.json'),CopyTextError)
 assert.throws(()=>checkCopyText('"cookie": {"sid":"private-data"}','package-lock.json'),CopyTextError)
 assert.throws(()=>checkCopyText(npm+', "password": "private-data"','package-lock.json'),CopyTextError)
 for(const text of ['ob.matrix_world@a.co','mail@example.org','a@b.co','apiKey: env.XXX',"API_KEY: 'synthetic-key'"]){
  assert.throws(()=>checkText(text))
  assert.throws(()=>checkCopyText(text,'memo.txt'),CopyTextError)
 }
 for(const text of ['person@example.org','contact = "ob.matrix_world@a.co"','# ground.matrix_world@v.co',
  'x = """\npoint = ob.matrix_world@a.co\n"""','x = ob.matrix_world@a.com']){
  assert.throws(()=>checkCopyText(py+text,'valley.py'),e=>e instanceof CopyTextError&&e.kind==='身份信息')
 }
 assert.equal(maskCopyIdentity(py+'mail@example.org'),py+'[email]')
 for(const raw of ['// apiKey = "private-data"','/* Authorization: Bearer private-data */',
  'const token = "apiKey: private-data";','const apiKey = env.KEY || "private-data";',
  'const apiKey = env.KEY\n  ?? "private-data";','const apiKey = this.config.apiKey + "private-data";',
  'const password = Buffer.from("private-data", "base64");','const password = Buffer.from(value || "private-data");',
  'const o = {apiKey: "synthetic-key-private-data"};', 'const o = {apiKey: env.KEY, secret: "private-data"};',
  'const o = {Authorization: `Bearer ${this.options.apiKey}private-data`};',
  'const o = {Authorization: `Bearer private-data${this.options.apiKey}`};',
  'const o = {Authorization: `Bearer ${this.options.apiKey || "private-data"}`};',fake]){
  const code=js+'\n'+raw
  assert.throws(()=>checkCopyText(code,'client.ts'),e=>e instanceof CopyTextError&&e.code==='copy_sensitive'&&
    e.kind==='凭据格式'&&e.line===5&&e.column>0&&!e.message.includes('private-data'),raw)
  const req={input:[{type:'function_call_output',call_id:'bad',output:JSON.stringify({output:code,exit_code:0})}]}
  const result=outboundPayload(req,false,key)
  if(raw.includes('\n'))assert.equal(result.findings[0]?.action,'已省略本项',raw)
  else{
   assert.equal(result.findings[0]?.action,'已局部遮蔽',raw)
   assert.equal(JSON.parse(req.input[0].output).output,js+'\n[本机已遮蔽敏感内容]')
  }
  assert.doesNotMatch(JSON.stringify(req),/private-data/)
 }
})

test('本机工具调用历史按源码检查，JSON 参数、原生补丁和代码模式原样保留',()=>{
 const source=['point = ob.matrix_world@v.co','const client = {apiKey: env.XXX};',
  'const password = Buffer.from(payload.password, "utf8");',
  'const route = "http://127.0.0.1:3000/api/health";',
  '"cookie": {"version":"0.7.2"}'].join('\n')
 const args=JSON.stringify({path:'test.js',text:source})
 const patch='*** Begin Patch\n*** Add File: test.js\n+'+source.replaceAll('\n','\n+')+'\n*** End Patch'
 const req={input:[
  {type:'function_call',name:'write_file',namespace:'mcp__box',call_id:'store',arguments:args},
  {type:'custom_tool_call',name:'apply_patch',call_id:'patch',input:patch},
  {type:'custom_tool_call',name:'exec',namespace:'functions',call_id:'tools',
   input:'// @exec: {"yield_time_ms":100}\ntext(await tools.mcp__box__write_file('+args+'));\n'+
    'text(await tools.mcp__box__apply_patch('+JSON.stringify({patch})+'))'},
  {type:'function_call',name:'exec_command',call_id:'command',arguments:JSON.stringify({cmd:'echo http://localhost:3000/demo'})},
  {type:'function_call',name:'exec_command',call_id:'shell',
   arguments:JSON.stringify({cmd:'exec "$RELAY_TASK_SHELL" -c '+ "'"+source+"'"})}
 ]}
 const before=structuredClone(req)
 assert.deepEqual(outboundPayload(req,false,key,profile),{blocked:false,findings:[]})
 assert.deepEqual(req,before)
})

test('敏感调用只省略对应参数，保留协议、相邻调用和工具回执',()=>{
 const safe={type:'function_call',call_id:'ok',name:'read_file',namespace:'box',arguments:'{"path":"index.ts"}'}
 const result={type:'custom_tool_call_output',call_id:'exec',output:'Finished successfully'}
 for(const text of ['person@example.org',key,fake,profile+'\\notes','/home/sample/notes','http://10.2.3.4/service',
    'password="private-data"','apiKey: env.XXX || "private-data"', '-----BEGIN PRIVATE KEY-----']){
  const args=JSON.stringify({path:'file.js',text:'const config = {apiKey: env.KEY};\n'+text})
  const direct={type:'function_call',name:'mcp__box__write_file',call_id:'save',arguments:args}
  const nested={type:'custom_tool_call',name:'exec',namespace:'functions',call_id:'exec',status:'completed',
   input:'text(await tools.mcp__box__write_file('+args+'))'}
  const req={input:[structuredClone(safe),direct,nested,structuredClone(result)]}
  const report=outboundPayload(req,false,key,profile)
  assert.equal(report.blocked,false)
  assert.equal(report.findings.length,2)
  assert.ok(report.findings.every(x=>x.action==='已省略本项'&&x.source==='工具调用历史'))
  assert.deepEqual(JSON.parse(direct.arguments),{})
  assert.match(nested.input,/已省略/)
  assert.deepEqual(req.input[0],safe)
  assert.deepEqual(req.input[3],result)
  assert.deepEqual(req.input.map(v=>[v.type,v.call_id]),[
   ['function_call','ok'],['function_call','save'],['custom_tool_call','exec'],['custom_tool_call_output','exec']])
  assert.ok(!JSON.stringify({req,report}).includes(text))
  assert.deepEqual(outboundPayload(req,false,key,profile),{blocked:false,findings:[]})
 }
})

test('工具历史例外不适用于检索、伪装的用户输入或调用以外字段',()=>{
 const local='http://127.0.0.1:3000/health'
 const call={type:'function_call',name:'exec_command',call_id:'id',arguments:JSON.stringify({cmd:local})}
 for(const item of [{...call,role:'user'},{...call,role:'developer'},{...call,name:'web__run'},
   {...call,namespace:'web',name:'run'},{...call,call_id:''},{...call,id:key},
   {...call,metadata:{password:'private-data'}},{role:'user',content:'const apiKey = env.KEY;'},
   {type:'custom_tool_call',call_id:'search',name:'exec',input:'text(await tools.web__run({"url":"'+local+'"}))'}]){
  assert.equal(outboundPayload({input:[item]},false,key,profile).blocked,true)
 }
 assert.equal(publicSearchArguments({open:[{url:local}]}),false)
 assert.ok(outboundPayload({input:[{...call,arguments:key}]},true,key,profile).blocked)
})

test('Blender 矩阵表达式经原生命令、嵌套回执、带行号摘录与补丁往返不变',async()=>{
 const {copyFinding,maskCopyIdentity}=await import('../src/privacy.ts')
 const code=['ob.matrix_world@a.co','sc@Matrix.Translation','ground.matrix_world@v.co',
  'offset=ob.matrix_world@a.co-ground.matrix_world@v.co','point=(ground.matrix_world@v.co).x',
  'mat=sc@Matrix.Translation((1,2,3))'].join('\n')
 const lines=code.split('\n').map((x,i)=>['   1\t','2 | ','scene.py:3:',' 4  ','5: ','6: '][i]+x).join('\n')
 const patch='*** Begin Patch\n*** Update File: scene.py\n@@\n-ob.matrix_world@a.co\n+'+code.replaceAll('\n','\n+')+'\n*** End Patch'
 const script="python3 -c 'x = ob.matrix_world@a.co'\npython3 - <<'PY'\n"+code+'\nPY'
 const shell={cmd:'exec "$RELAY_TASK_SHELL" -c '+"'"+script.replaceAll("'","'\\''")+"'",workdir:'.'}
 const command='text(await tools.exec_command('+JSON.stringify(shell)+'))'
 const edit='text(await tools.mcp__box__apply_patch('+JSON.stringify({patch})+'))'
 const embedded=JSON.stringify({output:lines,metadata:{duration_seconds:0.01,exit_code:0}},null,2)
 const result=JSON.stringify({chunk_id:'abcd',session_id:32,wall_time_seconds:0.1,original_token_count:120,output:lines})
 const cli='Script completed\nWall time: 0.1 seconds\nOutput:\n'+result
 for(const text of [code,lines,patch,script]){
  assert.equal(copyFinding(text),undefined,text)
  assert.equal(maskCopyIdentity(text),text)
 }
 assert.equal(copyFinding(code,false,'scene.py'),undefined)
 const req={input:[
  {type:'function_call',name:'exec_command',arguments:JSON.stringify(shell,null,2),call_id:'run'},
  {type:'custom_tool_call',namespace:'functions',name:'exec',input:command+';\n'+edit,call_id:'batch'},
  {type:'custom_tool_call',name:'apply_patch',input:patch,call_id:'edit'},
  ...[code,lines,patch,command,edit,embedded,result,cli,
   [{type:'input_text',text:cli}],JSON.stringify({content:[{type:'text',text:JSON.stringify(result)}]})]
   .map((output,i)=>({type:'custom_tool_call_output',call_id:'receipt-'+i,output}))
 ]}
 const before=structuredClone(req)
 assert.deepEqual(outboundPayload(req,false,key,profile),{blocked:false,findings:[]})
 assert.deepEqual(req,before)
})
test('混合回执在解码后只遮蔽敏感内容，保留矩阵、退出码与进程编号',()=>{
 const code='   22 | ground.matrix_world@v.co\n23: mat = sc@Matrix.Translation((1,2,3))'
 const mixed=code+'\ncontact="person@example.org"\npassword = "synthetic-value"\n'+key+'\n'+profile+'\\private\n验证完成'
 const envelope=text=>JSON.stringify({session_id:27,exit_code:0,output:text,stderr:'fixture'})
 const req={input:[{type:'custom_tool_call_output',call_id:'mixed',output:[
  {type:'input_text',text:envelope(mixed)},{type:'input_text',text:envelope(code)}]}]}
 const cleaned=outboundPayload(req,false,key,profile)
 assert.equal(cleaned.blocked,false)
 assert.equal(cleaned.findings[0].action,'已局部遮蔽')
 const [receipt]=req.input
 assert.equal(receipt.call_id,'mixed')
 assert.equal(receipt.output[1].text,envelope(code))
 const parsed=JSON.parse(receipt.output[0].text)
 assert.equal(parsed.session_id,27)
 assert.equal(parsed.exit_code,0)
 assert.ok(parsed.output.startsWith(code+'\ncontact="[email]"'))
 assert.ok(parsed.output.endsWith('验证完成'))
 for(const raw of ['person@example.org','synthetic-value',key,'FixtureOnly'])assert.ok(!JSON.stringify(req).includes(raw))
 assert.deepEqual(outboundPayload(req,false,key,profile),{blocked:false,findings:[]})
 for(const value of ['john+ob.matrix_world@a.co','ground.matrix_world@v.co-mail.com','ob.matrix_world@a.com',
  'contact = ob.matrix_world@a.co','address="ob.matrix_world@a.co"','# ground.matrix_world@v.co']){
  assert.equal(scan(tool(value),false).blocked,true,value)
 }
 for(const value of ['password = """\nprivate-data\n"""','password = foo\n  ?? "private-data"',
   '-----BEGIN PRIVATE KEY-----\nprivate-data\n-----END PRIVATE KEY-----']){
  const req={input:[{type:'function_call_output',call_id:'multi',output:code+'\n'+value+'\nend'}]}
  assert.equal(outboundPayload(req,false,key).blocked,false)
  assert.doesNotMatch(JSON.stringify(req),/private-data/)
 }
})
