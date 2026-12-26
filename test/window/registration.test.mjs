import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {fixture} from '../qa/fixture.mjs';
import {sandbox,desk,mcp} from '../demo/helpers.mjs';

const extra=`
 export {config} from './src/policy.ts';
 export {localSites,siteCommands} from './src/application/sites.ts';
 export {publicTransport,publicLookup} from './src/transport/public-http.ts';
 export {publicEndpoint} from './src/config/endpoint.ts';
 export {closeWindows} from './src/transport/window.ts';
 export {shared} from './src/transport/circuit.ts';
`;
const proposal=(hash,id='lab-01')=>({op:'register',operation_id:randomUUID(),expected_hash:hash,provider:id,
 baseURL:'https://'+id+'.example.org/v1/',model:'lab/test-1.0',manual_model:true});
async function setup(t){
 const fetchBefore=globalThis.fetch;
 t.after(()=>{globalThis.fetch=fetchBefore});
 const f=await fixture(extra),a=f.api;
 t.after(()=>{a.closeWindows();a.shared.close();f.close()});
 return f;
}

test('新增站点只保存在加密记录，不改原文件，不读取凭据；相同编号和过期窗口不能改绑',async t=>{
 const {api:a,tmp}=await setup(t);
 const file=path.join(tmp,'profiles.json'),before=fs.readFileSync(file,'utf8');
 const start=a.localSites({op:'list'}),q=proposal(start.registry_hash);
 const first=a.localSites(q);
 assert.equal(first.baseURL,'https://lab-01.example.org/v1');
 assert.equal(first.credential_name,'WORKER_LAB_01_KEY');
 assert.equal(a.config.providers[q.provider].backend,'codex');
 assert.deepEqual(a.localSites(q),first);
 assert.throws(()=>a.localSites({...q,model:'other'}),/不一致/);
 assert.throws(()=>a.localSites(proposal(start.registry_hash,'lab-02')),/列表已变更/);
 const list=a.localSites({op:'list'}),current=proposal(list.registry_hash);
 assert.throws(()=>a.localSites(current),/站点编号/);
 assert.throws(()=>a.localSites({...current,provider:'lab_01',baseURL:'https://lab.example.org'}),/凭据名称/);
 assert.throws(()=>a.localSites({...current,provider:'alias'}),/地址已登记/);
 assert.equal(list.sites.find(r=>r.provider===q.provider).rolling.requests,0);
 assert.equal(fs.existsSync(path.join(a.state,'profiles.json')),false);
 assert.equal(fs.readFileSync(file,'utf8'),before);
 const row=a.store().db.prepare("SELECT value FROM meta WHERE key='registered-sites:v1'").get();
 assert.ok(!row.value.includes('lab-01'));
});

test('手动登记拒绝本机、私有、带身份或带参数的地址，不向表单开放静默执行或任意凭据绑定',async t=>{
 const {api:a}=await setup(t);
 const q=proposal(a.localSites({op:'list'}).registry_hash);
 for(const baseURL of [
  'http://example.org/v1','https://127.1/v1','https://[::1]:8000','https://[fd00::7]/v1','https://[::ffff:10.1.1.1]',
  'https://localhost./v1','https://box.local/','https://host.internal','https://100.64.10.11','https://0.0.0.0',
  'https://192.168.10.3:8000','https://foo','https://name@example.org/v1','https://example.org/v1?query',
  'https://example.org/v1#fragment','https://example.org/a/../b','https://alpha.example.org./v1',
  'https://beta.example.org/v1','https://example.org/v1/responses','https://example.org/v1/models'
 ])assert.throws(()=>a.localSites({...q,baseURL}),baseURL);
 for(const fields of [{provider:'constructor'},{provider:'auto'},{provider:'xingchi'},{provider:'keyruo'},
  {backend:'sdk'},{secret:'not-a-field'},{apiKey:'not-a-field'},{model:'bad model'}])
  assert.throws(()=>a.localSites({...q,...fields}));
 assert.equal(a.localSites({op:'list'}).sites.length,1);
 assert.equal(a.publicEndpoint('https://API.example.org:443/custom/v1/'),'https://api.example.org/custom/v1');
});

test('模拟 DNS 只把公开地址交给连接器，所有结果为内网时停止，登记和预览均不查 DNS',async t=>{
 const {api:a}=await setup(t);
 const simulate=(rows,all)=>new Promise((resolve,reject)=>{
  const lookup=a.publicLookup((_host,opts,done)=>{assert.equal(opts.all,true);done(null,rows)});
  lookup('example.org',{all},(err,addresses,family)=>err?reject(err):resolve([addresses,family]));
 });
 const privateOnly=[{address:'::1',family:6},{address:'10.0.0.7',family:4},{address:'::ffff:192.168.1.1',family:6}];
 const publicRecord={address:'8.8.8.8',family:4};
 await assert.rejects(simulate(privateOnly,true),/公开网络/);
 assert.deepEqual(await simulate([...privateOnly,publicRecord],false),[publicRecord.address,4]);
 assert.deepEqual(await simulate([publicRecord,...privateOnly],true),[[publicRecord],undefined]);
 const base='https://a.example.org/v1',send=a.publicTransport(base);
 await assert.rejects(send(base+'/other'),/未授权/);
 const before=globalThis.fetch;
 try{
  globalThis.fetch=async (url,options)=>{
   assert.equal(url,base+'/responses');
   assert.equal(options.redirect,'error');
   assert.equal(options.credentials,'omit');
   assert.equal(typeof options.dispatcher.dispatch,'function');
   return Response.json({offline:true});
  };
  assert.deepEqual(await (await send(base+'/responses')).json(),{offline:true});
 }finally{globalThis.fetch=before}
});

test('四进程同一登记回执、下一站并发注册只能一个成功，旧进程刷新后不丢绑定',async t=>{
 const {api:a,tmp,url}=await setup(t);
 const q=proposal(a.localSites({op:'list'}).registry_hash);
 const child=async req=>{
  const code='import * as a from '+JSON.stringify(url)+';globalThis.fetch=()=>{throw Error("offline")};'+
    'try{console.log(JSON.stringify(a.localSites('+JSON.stringify(req)+')))}'+
    'catch(e){console.log(JSON.stringify({error:e.message,code:e.code,errcode:e.errcode}))}';
  const {stdout}=await promisify(execFile)(process.execPath,['--input-type=module','-e',code],{cwd:tmp,
   env:{LOCALAPPDATA:tmp,USERPROFILE:tmp,HOME:tmp,TMPDIR:tmp},timeout:15000});
  return JSON.parse(stdout);
 };
 const receipts=await Promise.all(Array.from({length:4},()=>child(q)));
 assert.ok(receipts.every(r=>r.ok),JSON.stringify(receipts.filter(r=>!r.ok).map(({code,errcode})=>({
   code:typeof code==='string'&&/^ERR_[A-Z0-9_]{1,48}$/.test(code)?code:'unknown',
   errcode:Number.isSafeInteger(errcode)?errcode:undefined
  }))));
 assert.deepEqual(receipts,Array(4).fill(receipts[0]));
 const list=a.localSites({op:'list'});
 assert.equal(list.sites.length,2);
 const changes=await Promise.all(['aa','bb'].map(id=>child(proposal(list.registry_hash,id))));
 assert.equal(changes.filter(r=>r.ok).length,1);assert.equal(changes.filter(r=>r.error?.includes('列表已变更')).length,1);
 assert.equal(a.localSites({op:'list'}).sites.length,3);
});

test('解包入口通过工作台登记，已启动的 MCP 可见且只能创建待确认任务，演练不共享站点',async t=>{
 const root=sandbox(t),main=await desk(t,root,false),offline=await desk(t,root,true);
 const invoke=await mcp(t,root,main.server);
 const before=await invoke('worker_list');
 const list=()=>main.post('action',{action:'local_sites',op:'list'});
 const {registry_hash}=await list();
 const q=proposal(registry_hash,'new-lab');
 await main.post('action',{action:'local_sites',...q});
 await offline.post('action',{action:'local_sites',...q},400);
 const rows=await invoke('worker_list');
 assert.equal(rows.providers.length,before.providers.length+1);
 assert.deepEqual(rows.providers.at(-1).id,q.provider);
 assert.equal(rows.providers.at(-1).mode,'interactive');
 assert.doesNotMatch(JSON.stringify(rows.providers),/WORKER_NEW_LAB_KEY/);
 const job=await invoke('worker_spawn',{provider:q.provider,approved_providers:[q.provider],task:'合成测试，未确认',classification:'public',
  operation_id:randomUUID(),expected_version:0});
 assert.equal(job.status,'awaiting_confirmation');assert.equal(job.model,q.model);
 const detail=await main.post('detail',{id:job.job_id});
 assert.equal(detail.site,'new-lab.example.org');
 assert.equal((await list()).sites.at(-1).rolling.requests,0);
 assert.equal((await offline.post('list')).providers.length,1);
});

test('本机工作台命令使用实际插件目录，兼容带引号的解压路径和独立缓存',async t=>{
 const {api:a}=await setup(t);
 const local=a.siteCommands(String.raw`D:\O'Brien $archive\plugins\relay-workers`,()=>true);
 assert.equal(local.setKey,String.raw`& 'D:\O''Brien $archive\manage.ps1' -Action SetKey -Name `);
 assert.equal(local.client,String.raw`node 'D:\O''Brien $archive\plugins\relay-workers\client.mjs'`);
 const cache=a.siteCommands(String.raw`E:\apps\cache\2.3.1`,()=>false);
 assert.equal(cache.setKey,String.raw`& 'E:\apps\cache\2.3.1\vault.ps1' -Action set -Name `);
 assert.equal(cache.client,String.raw`node 'E:\apps\cache\2.3.1\client.mjs'`);
});
