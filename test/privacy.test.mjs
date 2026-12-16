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
  assert.match(item.input[0].output,/第 3 行第 3 列/)
  assert.doesNotMatch(item.input[0].output,/synthetic-value|10\.0|hidden/)
 }
})
