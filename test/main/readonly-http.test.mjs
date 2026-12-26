import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {fixture} from '../qa/fixture.mjs';

function mockResponse(statusCode,headers,chunks=[]){
 const stream=Readable.from(chunks.map(c=>Buffer.isBuffer(c)?c:Buffer.from(c)));
 stream.statusCode=statusCode;
 stream.headers=headers;
 return stream;
}

const mkId=n=>n.toString(16).padStart(32,'0');

test('ReadonlyHttp: 默认关闭、策略收缩、禁止扩权、工作区指纹联动',async t=>{
 const f=await fixture(`
  export {baseline,presetProfile,commandProfile} from './shared/compute.ts';
  export {computeProfile,checkDelegation} from './src/config/compute.ts';
  export {ReadonlyHttpProxy} from './src/transport/readonly-http.ts';
 `);
 t.after(f.close);
 const {baseline,presetProfile,commandProfile,computeProfile,checkDelegation,ReadonlyHttpProxy}=f.api;

 // Default off across baseline and ALL presets including all_allow
 assert.equal(baseline.readonly_http_hosts,undefined);
 for(const p of ['review','standard','autonomous','all_allow']){
  assert.equal(presetProfile(p).readonly_http_hosts,undefined,p);
 }
 // Stripped when execution is not allowed
 const stripped=commandProfile({workspace_cli:true,readonly_http_hosts:['docs.python.org']},false);
 assert.equal(stripped.readonly_http_hosts,undefined);
 // Deduplicated & validated
 const prof=computeProfile({readonly_http_hosts:['Docs.Python.Org','docs.python.org','api.github.com']});
 assert.deepEqual(prof.readonly_http_hosts,['docs.python.org','api.github.com']);
 for(const bad of ['127.0.0.1','localhost','internal.local','*.python.org','docs.python.org:443']){
  assert.throws(()=>computeProfile({readonly_http_hosts:[bad]}),bad);
 }
 // Delegation: workspace without allowlist cannot delegate; subset allowed, superset blocked
 assert.throws(()=>checkDelegation({readonly_http_hosts:['docs.python.org']},{}),/只读网络域名/);
 assert.doesNotThrow(()=>checkDelegation({readonly_http_hosts:['docs.python.org']},{readonly_http_hosts:['docs.python.org','api.github.com']}));
 assert.throws(()=>checkDelegation({readonly_http_hosts:['evil.example.com']},{readonly_http_hosts:['docs.python.org']}),/只读网络域名/);

 // Empty allowlist proxy rejects every request with proxy_disabled
 const frames=[];
 const audits=[];
 const disabled=new ReadonlyHttpProxy([],()=>true,async fr=>frames.push(fr),{onAudit:ev=>audits.push(ev)});
 assert.equal(disabled.enabled,false);
 await disabled.handle({id:mkId(1),method:'GET',path:'/docs.python.org/3/'});
 assert.deepEqual(frames,[{id:mkId(1),status:403,end:true}]);
 assert.equal(audits[0].deny_reason,'proxy_disabled');
});

test('ReadonlyHttp: SSRF/DNS 混合记录与保留地址拦截、方法与请求头清洗、固定 IP+SNI、3xx 逐跳校验、MIME/魔数/大小与审计',async t=>{
 const f=await fixture(`
  export {isStrictPublicIp,strictResolvePublic} from './src/transport/public-http.ts';
  export {ReadonlyHttpProxy,sanitizeRequestHeaders,parseReadonlyTarget} from './src/transport/readonly-http.ts';
 `);
 t.after(f.close);
 const {isStrictPublicIp,strictResolvePublic,ReadonlyHttpProxy,sanitizeRequestHeaders,parseReadonlyTarget}=f.api;

 // 1. Strict IP blocking (RFC1918, loopback, link-local/IMDS, CGNAT, ULA, IPv4-mapped IPv6, NAT64, benchmark)
 for(const bad of [
  '127.0.0.1','10.0.0.1','172.16.5.1','192.168.1.1','169.254.169.254','100.64.0.1','198.18.0.1','0.0.0.0',
  '::1','fe80::1','fc00::1','fd00:ec2::254','64:ff9b::1.1.1.1','::ffff:127.0.0.1','::ffff:169.254.169.254'
 ])assert.equal(isStrictPublicIp(bad),false,'should block '+bad);
 for(const good of ['93.184.216.34','1.1.1.1','2606:2800:220:1:248:1893:25c8:1946']){
  assert.equal(isStrictPublicIp(good),true,'should allow '+good);
 }

 // Mixed DNS records (1 public + 1 private) MUST fail closed!
 const mixedResolve=(_h,_o,cb)=>cb(null,[{address:'93.184.216.34',family:4},{address:'10.0.0.2',family:4}]);
 await assert.rejects(()=>strictResolvePublic('docs.python.org',mixedResolve));

 // 2. Header allowlist & secret stripping
 const fakeKey='sk-'+'a1b2c3d4'.repeat(4);
 const clean=sanitizeRequestHeaders({
  Authorization:'Bearer '+fakeKey,
  Cookie:'session=abc',
  'Proxy-Authorization':'Basic xxx',
  Referer:'https://internal.corp/secret',
  Origin:'https://evil.test',
  'X-Forwarded-For':'127.0.0.1',
  Accept:'application/json',
  'Accept-Language':'en-US',
  'If-None-Match':'"etag-1"',
  'If-Modified-Since':fakeKey
 });
 assert.equal(clean.Authorization,undefined);
 assert.equal(clean.Cookie,undefined);
 assert.equal(clean['Proxy-Authorization'],undefined);
 assert.equal(clean.Referer,undefined);
 assert.equal(clean.Origin,undefined);
 assert.equal(clean['X-Forwarded-For'],undefined);
 assert.equal(clean.Accept,'application/json');
 assert.equal(clean['Accept-Language'],'en-US');
 assert.equal(clean['If-None-Match'],'"etag-1"');
 assert.equal(clean['If-Modified-Since'],undefined); // stripped because credential-like
 assert.equal(clean['Accept-Encoding'],'identity');

 // Target validation: rejects traversal & credentials in query
 assert.equal(parseReadonlyTarget('/docs.python.org/a/../secret',['docs.python.org']).ok,false);
 assert.equal(parseReadonlyTarget('/docs.python.org/doc?token='+fakeKey,['docs.python.org']).deny_reason,'credential_in_url');
 assert.equal(parseReadonlyTarget('/docs.python.org/doc?page=2&lang=en',['docs.python.org']).ok,true);

 // 3. End-to-end proxy behavior with mocked DNS & opener
 const dnsMap={
  'docs.python.org':[{address:'93.184.216.34',family:4}],
  'cdn.python.org':[{address:'151.101.1.69',family:4}],
  'rebind.python.org':[{address:'93.184.216.34',family:4},{address:'169.254.169.254',family:4}]
 };
 const resolve=(host,_opts,cb)=>{
  if(dnsMap[host])cb(null,dnsMap[host]);
  else cb(Object.assign(new Error('ENOTFOUND'),{code:'ENOTFOUND'}),[]);
 };

 const seenOpens=[];
 const frames=[];
 const audits=[];
 let authOk=true;
 const proxy=new ReadonlyHttpProxy(['docs.python.org','cdn.python.org','rebind.python.org'],()=>authOk,async fr=>frames.push(fr),{
  maxBytes:128,
  maxRedirects:2,
  resolve,
  onAudit:ev=>audits.push(ev),
  open:async args=>{
   seenOpens.push({host:args.url.hostname,path:args.url.pathname+args.url.search,pinned:args.pinned.address,method:args.method,headers:args.headers});
   const p=args.url.pathname;
   if(p==='/ok')return mockResponse(200,{'content-type':'text/markdown; charset=utf-8','set-cookie':'a=1'},['# Hello docs']);
   if(p==='/redir-ok')return mockResponse(302,{location:'https://cdn.python.org/final'});
   if(p==='/final')return mockResponse(200,{'content-type':'application/json'},['{"ok":true}']);
   if(p==='/redir-evil')return mockResponse(302,{location:'https://evil.org/steal'});
   if(p==='/redir-http')return mockResponse(301,{location:'http://docs.python.org/ok'});
   if(p==='/redir-loop')return mockResponse(302,{location:'https://docs.python.org/redir-loop'});
   if(p==='/binary-ct')return mockResponse(200,{'content-type':'application/octet-stream'},['hello']);
   if(p==='/fake-elf')return mockResponse(200,{'content-type':'text/plain'},[Buffer.from([0x7f,0x45,0x4c,0x46,2,1,1,0])]);
   if(p==='/too-big')return mockResponse(200,{'content-type':'text/plain'},['x'.repeat(200)]);
   if(p==='/gzip')return mockResponse(200,{'content-type':'text/plain','content-encoding':'gzip'},['abc']);
   return mockResponse(404,{'content-type':'text/plain'},['missing']);
  }
 });

 // Normal GET with pinned IP + untrusted header + audit without query
 await proxy.handle({id:mkId(10),method:'GET',path:'/docs.python.org/ok?secret_query=hidden',headers:{Authorization:'Bearer leaked',Accept:'text/markdown'}});
 assert.equal(seenOpens[0].pinned,'93.184.216.34');
 assert.equal(seenOpens[0].headers.Authorization,undefined);
 assert.equal(frames[0].status,200);
 assert.equal(frames[0].untrusted,true);
 assert.equal(frames[0].source_host,'docs.python.org');
 assert.equal(Buffer.from(frames[1].data,'base64').toString('utf8'),'# Hello docs');
 assert.equal(frames[2].end,true);
 assert.equal(audits.at(-1).decision,'allow');
 assert.equal(audits.at(-1).path_prefix,'/ok');
 assert.doesNotMatch(JSON.stringify(audits.at(-1)),/secret_query|hidden/);

 // Method & body rejections
 await proxy.handle({id:mkId(11),method:'POST',path:'/docs.python.org/ok'});
 assert.equal(audits.at(-1).status,405);
 await proxy.handle({id:mkId(12),method:'GET',path:'/docs.python.org/ok',has_body:true});
 assert.equal(audits.at(-1).status,400);

 // Mixed DNS rebind host blocked fail-closed
 await proxy.handle({id:mkId(13),method:'GET',path:'/rebind.python.org/ok'});
 assert.equal(audits.at(-1).deny_reason,'non_public_dns');
 assert.equal(audits.at(-1).status,403);

 // Allowed redirect across allowlisted hosts succeeds & pins new IP
 frames.length=0;
 await proxy.handle({id:mkId(14),method:'GET',path:'/docs.python.org/redir-ok'});
 assert.equal(frames[0].status,200);
 assert.equal(frames[0].source_host,'cdn.python.org');
 assert.equal(audits.at(-1).redirect_hops,1);
 assert.equal(seenOpens.at(-1).pinned,'151.101.1.69');

 // Disallowed redirect host, HTTP downgrade, and redirect loop all blocked
 await proxy.handle({id:mkId(15),method:'GET',path:'/docs.python.org/redir-evil'});
 assert.equal(audits.at(-1).deny_reason,'redirect_host_not_allowed');
 await proxy.handle({id:mkId(16),method:'GET',path:'/docs.python.org/redir-http'});
 assert.equal(audits.at(-1).deny_reason,'redirect_protocol_blocked');
 await proxy.handle({id:mkId(17),method:'GET',path:'/docs.python.org/redir-loop'});
 assert.equal(audits.at(-1).deny_reason,'too_many_redirects');

 // Disallowed MIME, binary ELF magic spoofed as text/plain, size cap, and gzip compression blocked
 await proxy.handle({id:mkId(18),method:'GET',path:'/docs.python.org/binary-ct'});
 assert.equal(audits.at(-1).status,415);
 await proxy.handle({id:mkId(19),method:'GET',path:'/docs.python.org/fake-elf'});
 assert.equal(audits.at(-1).deny_reason,'binary_payload_detected');
 await proxy.handle({id:mkId(20),method:'GET',path:'/docs.python.org/too-big'});
 assert.equal(audits.at(-1).status,413);
 await proxy.handle({id:mkId(21),method:'GET',path:'/docs.python.org/gzip'});
 assert.equal(audits.at(-1).deny_reason,'encoded_response');

 // Dynamic authorization revocation blocks immediately
 authOk=false;
 await proxy.handle({id:mkId(22),method:'GET',path:'/docs.python.org/ok'});
 assert.equal(audits.at(-1).deny_reason,'unauthorized');
});
