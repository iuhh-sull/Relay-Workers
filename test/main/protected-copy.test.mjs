import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomBytes} from 'node:crypto';
import {fixture} from '../qa/fixture.mjs';

const key=randomBytes(32);
const digest=text=>createHmac('sha256',key).update(text).digest('hex');
const bytes=s=>Buffer.from(s,'utf8');
const sensitive='demo-'+randomBytes(10).toString('hex');
const assignment='const apiKey = "'+sensitive+'";';
const file='src/settings.ts';

test('局部脱敏保留 UTF-8、BOM、CRLF 和非敏感改动，写回原值不依赖长期明文映射',async t=>{
 const f=await fixture("export * from './src/permissions/protected-copy.ts'; export {copyFinding} from './src/privacy.ts';");
 t.after(f.close);
 const {maskProtected,restoreProtected,hasProtectedMarker,copyFinding}=f.api;
 for(const [name,source] of [
  [file,'\uFEFF// 中文\r\n'+assignment+'\r\nconst retry=2;\r\n'],
  ['conf.json',JSON.stringify({password:sensitive,api_key:'值'+sensitive,retry:2},null,2)],
  ['config.py',"password = '"+sensitive+"'\nretry = 2\n"]
 ]){
  const host=bytes(source);
  assert.ok(copyFinding(source,false,name));
  const view=maskProtected(name,host,digest);
  assert.ok(view,name);
  assert.ok(hasProtectedMarker(view));
  assert.ok(!view.includes(sensitive));
  assert.equal(copyFinding(view.toString(),false,name),undefined);
  if(name.endsWith('.json'))assert.equal(JSON.parse(view).retry,2);
  const edited=bytes(view.toString().replace(/2(?=[;,]?\r?\n)/,'9'));
  const expected=bytes(source.replace(/2(?=[;,]?\r?\n)/,'9'));
  assert.notDeepEqual(edited,view);
  assert.deepEqual(restoreProtected(name,host,edited,digest),expected);
  assert.deepEqual(maskProtected(name,expected,digest),edited);
  assert.deepEqual(restoreProtected(name,host,view,digest),host);
 }
});

test('拒绝放错位置、跨文件、重复、缺失、伪造、改写的受保护内容和过期原件',async t=>{
 const f=await fixture("export * from './src/permissions/protected-copy.ts';");
 t.after(f.close);
 const {maskProtected,restoreProtected}=f.api;
 const src=[assignment,'const n=1;','const password = "'+sensitive+'";'].join('\n');
 const host=bytes(src),view=maskProtected(file,host,digest);
 assert.ok(view);
 const [a,b,c]=view.toString().split('\n');
 const marker=a.match(/\[relay-protected-[a-f0-9]{64}\]/)[0];
 assert.ok(!c.includes(marker));
 assert.equal(maskProtected(file,bytes('// new\n'+src),digest).toString(),'// new\n'+view);
 for(const rows of [
  [a,b,a,c],[b,a,c],[c,b,a],[b,c],[a,b,c,marker],
  [a.replace(marker,''),b,c],[a.replace(marker,'[relay-protected-'+'0'.repeat(64)+']'),b,c],
  [a.replace('apiKey','password'),b,c],[a,b,c,assignment]
 ])assert.equal(restoreProtected(file,host,bytes(rows.join('\n')),digest),undefined);
 assert.equal(restoreProtected('src/other.ts',host,view,digest),undefined);
 assert.equal(restoreProtected(file,bytes(src.replace(sensitive,'changed')),view,digest),undefined);
 assert.equal(restoreProtected(file,host,Buffer.concat([view,Buffer.of(255)]),digest),undefined);
 assert.equal(maskProtected(file,view,digest),undefined);
});

test('safe import, comment or blank line offsets round-trip without accepting a displaced assignment',async t=>{
 const f=await fixture("export * from './src/permissions/protected-copy.ts';");
 t.after(f.close);
 const {maskProtected,restoreProtected}=f.api;
 const source=assignment+'\nconst count = 1;\nconst password = "'+sensitive+'";\n';
 const host=bytes(source),view=maskProtected(file,host,digest);
 const pre='import {limit} from "./limits";\n// explanation\n\n';
 const edit=pre+view.toString().replace('count = 1;', 'count = 2;\n// other');
 const changed=bytes(pre+source.replace('count = 1;', 'count = 2;\n// other'));
 assert.deepEqual(restoreProtected(file,host,bytes(edit),digest),changed);
 assert.deepEqual(restoreProtected(file,changed,view,digest),host);
 const [one,code,two]=view.toString().split('\n');
 for(const prefix of ['/*\n','const template = '+String.fromCharCode(96)+'\n','function f(){\n','// note\n'+code+'\n'])
  assert.equal(restoreProtected(file,host,bytes(prefix+one+'\n'+two),digest),undefined);
 const py=bytes('api_key = "'+sensitive+'"\n');
 const pyView=maskProtected('src/app.py',py,digest);
 const head='from pathlib import Path\n# note\n';
 assert.deepEqual(restoreProtected('src/app.py',py,bytes(head+pyView),digest),bytes(head+py));
});

for(const [name,source,allowed,rejected] of [
 [file,assignment,[
  'import type { Config, Options as Opt } from "./types";',
  'import type Options from "./types";',
  'import type * as Types from "./types";',
  'import setup, { load as read, type Options, } from "@demo/settings";',
  'import setup,{load} from "./settings"',
 ],[
  'import type { A,\n B } from "./types";',
  'import type { A } from "./types"; check()',
  'import type Config, { Options } from "./types";',
  'import type { Options } from "./types" with { type: "json" };',
  'import type { A } from "./types"; // note',
  'import load, { value /* note */ } from "./settings"',
  'import load, { first second } from "./settings"',
  'import load, { first,, second } from "./settings"',
  'import load, { first } from '+String.fromCharCode(96)+'./settings'+String.fromCharCode(96),
  'import load, { first } from "./settings";\nif (flag) {',
 ]],
 ['app.py','api_key = "'+sensitive+'"',[
  'import os, sys as system, pathlib',
  'import pkg.sub as sub, other.helpers',
  'from pathlib import Path, PurePath as Pure',
  'from .types import A,B',
 ],[
  'import os, sys; check()',
  'import os,, sys',
  'from pkg import a, b # note',
  'from pkg import a, b,',
  'from pkg import a, b.c',
  'from pkg import (a,\n b)',
  'import os, '+String.fromCharCode(92)+'\n sys',
  'from pkg import a,b\nif flag:',
 ]]
])test('protected imports in '+name+' require one complete statement and unchanged markers',async t=>{
 const f=await fixture("export * from './src/permissions/protected-copy.ts';");
 t.after(f.close);
 const {maskProtected,restoreProtected}=f.api;
 const host=bytes(source+'\r\n'),view=maskProtected(name,host,digest);
 assert.ok(view);
 for(const line of allowed){
  const head=line+'\r\n',changed=bytes(head+host),edit=bytes(head+view);
  assert.ok(restoreProtected(name,host,edit,digest)?.equals(changed),line);
  assert.ok(restoreProtected(name,changed,view,digest)?.equals(host),line);
  assert.equal(restoreProtected(name,host,bytes(head+' '+view),digest),undefined);
  assert.equal(restoreProtected(name,host,bytes(head+view+view),digest),undefined);
  assert.equal(restoreProtected(name,host,bytes(head+view.toString().replace('protected-','protected-0')),digest),undefined);
 }
 for(const line of rejected)assert.equal(restoreProtected(name,host,bytes(line+'\n'+view),digest),undefined,line);
 const list=Array.from({length:1800},(_,i)=>'n'+i).join(',');
 const long=name===file?'import { '+list+' } from "./types";':'from pkg import '+list;
 assert.equal(restoreProtected(name,host,bytes(long+'\n'+view),digest),undefined);
 if(name===file){
  const js='src/app.js',plain=maskProtected(js,host,digest);
  assert.ok(plain);
  assert.equal(restoreProtected(js,host,bytes(allowed[0]+'\n'+plain),digest),undefined);
  const mixed='import setup, { load as read } from "./settings";\n';
  assert.ok(restoreProtected(js,host,bytes(mixed+plain),digest)?.equals(bytes(mixed+host)));
 }
});

test('changing a comment or a scalar cannot end a block or multiline literal around a protected line',async t=>{
 const f=await fixture("export * from './src/permissions/protected-copy.ts';");
 t.after(f.close);
 const {maskProtected,restoreProtected}=f.api;
 const tick=String.fromCharCode(96),py='api_key = "'+sensitive+'"';
 for(const [name,head,tail,line,changed] of [
  [file,'/* example','*/',assignment,'/* example\n// */'],
  [file,'/* example\nconst n = "one";','*/',assignment,'/* example\nconst n = "*/ //";'],
  [file,'const doc = '+tick,tick+';',assignment,'const doc = '+tick+'\n// '+tick+';'],
  ['app.py','doc = """','"""',py,'doc = """\n# """']
 ]){
  const source=[head,line,tail].join('\n'),host=bytes(source);
  const view=maskProtected(name,host,digest);
  assert.ok(view);
  const edit=bytes(view.toString().replace(head,changed).slice(0,-tail.length));
  assert.equal(restoreProtected(name,host,edit,digest),undefined,head);
  const note=name===file?'// note\n':'# note\n';
  assert.deepEqual(restoreProtected(name,host,bytes(note+view),digest),bytes(note+source));
 }
});

test('common credential assignments mask quoted values and reject malformed or ambiguous configuration',async t=>{
 const f=await fixture("export * from './src/permissions/protected-copy.ts'; export {copyFinding,redact} from './src/privacy.ts';");
 t.after(f.close);
 const {maskProtected,restoreProtected,copyFinding,redact}=f.api;
 for(const key of ['client_secret','webhook_secret','jwt_secret','signing_key','oauth_token']){
  for(const [name,source] of [
   ['src/app.ts','const '+key+' = "'+sensitive+'";'],
   ['app.json','{"'+key+'":"'+sensitive+'"}'],
   ['app.yaml','backend:\n  '+key+': "'+sensitive+'" # note\n  n: 1'],
   ['app.yml',key+": '"+sensitive+"'"],
   ['app.toml','[backend]\n'+key+' = "'+sensitive+'"\nn = 1']
  ]){
   const tag=name+' / '+key;
   assert.equal(copyFinding(source,false,name)?.kind,'凭据格式',tag);
   assert.ok(!redact(source).includes(sensitive),tag);
   const values=new Set(),view=maskProtected(name,bytes(source),digest,values);
   assert.ok(view&&!view.includes(sensitive)&&values.has(sensitive),tag);
   assert.equal(copyFinding(view.toString(),false,name),undefined,tag);
   const prefix=/\.(?:toml|ya?ml)$/.test(name)?'# added\n':'\n';
   assert.deepEqual(restoreProtected(name,bytes(source),bytes(prefix+view),digest),bytes(prefix+source),tag);
   if(source.includes('backend'))assert.equal(restoreProtected(name,bytes(source),bytes(view.toString().replace('backend','public')),digest),undefined);
  }
 }
 for(const [name,source] of [
  ['config.toml','password = "'+sensitive+'"'],
  ['app.toml','password = """'+sensitive+'"""'],
  ['app.toml','password = "'+sensitive+'" + variable'],
  ['app.yaml','password: '+sensitive],
  ['app.yaml','password: |\n  '+sensitive],
  ['app.yaml','password: "'+sensitive+'" other'],
  ['app.yml','password: "'+sensitive+'"\n# '+sensitive]
 ])assert.equal(maskProtected(name,bytes(source),digest),undefined);
});

test('私钥、私密文件、混合隐私、不完整表达式和超限文本均退回整份核对',async t=>{
 const f=await fixture("export * from './src/permissions/protected-copy.ts'; export {copyFinding} from './src/privacy.ts';");
 t.after(f.close);
 const {maskProtected,copyFinding}=f.api;
 for(const source of [
  'no private data',assignment+'\n-----BEGIN '+'PRIVATE KEY-----',
  assignment+'\n// '+sensitive,assignment+'\n// someone@example.org',assignment+'\0',assignment+'\n'+'x'.repeat(1024*1024),
  assignment.replace(';',' + extra;'),assignment.replace(sensitive,'a\\"b'),
  ('password = "'+sensitive+'"\n').repeat(129)
 ])assert.equal(maskProtected(file,bytes(source),digest),undefined);
 for(const name of ['.env','dir/.env.test.ts','backup.pem','private/credentials.json','../app.ts'])
  assert.equal(maskProtected(name,bytes(assignment),digest),undefined);
 assert.equal(maskProtected(file,Buffer.concat([bytes(assignment),Buffer.of(255)]),digest),undefined);
 for(const text of ['[relay-protected-'+ 'a'.repeat(63)+']','[relay-protected-'+ 'a'.repeat(64)+']tail','[RELAY-PROTECTED-'+ 'a'.repeat(64)+']',sensitive])
  assert.ok(copyFinding(assignment.replace(sensitive,text),false,file));
});
