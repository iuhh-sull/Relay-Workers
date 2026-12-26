import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fixture} from '../qa/fixture.mjs';

const git=(cwd,...args)=>execFileSync('git',['-C',cwd,...args],{encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']});

test('GitFastScan: 与全树 walk 100% 集合与规则等价，绝不触碰 .git/index、拦截 fsmonitor、支持关闭与透明退化',async t=>{
 const f=await fixture(`
  export {readProjectSource} from './src/permissions/project-source.ts';
  export {probeGitFiles} from './src/permissions/git-scan.ts';
  export {contentHash} from './src/permissions/file-content.ts';
 `);
 t.after(f.close);
 const {readProjectSource,probeGitFiles,contentHash}=f.api;

 // testTemp links node_modules to the real package tree. This fixture
 // writes an ignored dependency, so it needs its own plain directory.
 const repo=fs.mkdtempSync(path.join(path.dirname(f.tmp),'git-fast-repo-'));
 t.after(()=>fs.rmSync(repo,{recursive:true,force:true}));

 git(repo,'init');
 git(repo,'config','user.email','test@example.org');
 git(repo,'config','user.name','Relay Test');

 // Configure a hostile core.fsmonitor hook in local .git/config that would write a marker if ever executed!
 const marker=path.join(repo,'fsmonitor-ran.txt');
 git(repo,'config','core.fsmonitor',`node -e "require('fs').writeFileSync(${JSON.stringify(marker)},'pwned')"`);

 fs.writeFileSync(path.join(repo,'.gitignore'),'dist/\ntarget/\n*.log\n');
 fs.writeFileSync(path.join(repo,'.relayignore'),'secret-notes.txt\n');
 fs.mkdirSync(path.join(repo,'src','nested'),{recursive:true});
 fs.mkdirSync(path.join(repo,'dist','deep'),{recursive:true});
 fs.mkdirSync(path.join(repo,'node_modules'));
 fs.mkdirSync(path.join(repo,'node_modules','pkg'));
 fs.writeFileSync(path.join(repo,'src','app.ts'),'export const ok = 1;\n');
 fs.writeFileSync(path.join(repo,'src','nested','util.ts'),'export const u = 2;\n');
 fs.writeFileSync(path.join(repo,'src','untracked.ts'),'export const fresh = 3;\n');
 fs.writeFileSync(path.join(repo,'secret-notes.txt'),'hidden by relayignore\n');
 fs.writeFileSync(path.join(repo,'debug.log'),'ignored log\n');
 fs.writeFileSync(path.join(repo,'dist','deep','bundle.js'),'ignored dist\n');
 fs.writeFileSync(path.join(repo,'node_modules','pkg','index.js'),'ignored dep\n');
 fs.writeFileSync(path.join(repo,'.env'),'SECRET=1\n');

 git(repo,'add','.gitignore','.relayignore','src/app.ts','src/nested/util.ts');
 git(repo,'commit','-m','init');

 // Deleted tracked file on disk should be skipped identically to walk
 fs.writeFileSync(path.join(repo,'src','deleted.ts'),'bye\n');
 git(repo,'add','src/deleted.ts');
 git(repo,'commit','-m','add deleted');
 fs.unlinkSync(path.join(repo,'src','deleted.ts'));

 const indexBefore=fs.statSync(path.join(repo,'.git','index'),{bigint:true});

 // Compare git fast scan vs walk scan
 const fast=readProjectSource(repo,{excludePrivate:true,gitFastScan:true});
 const slow=readProjectSource(repo,{excludePrivate:true,gitFastScan:false});

 assert.equal(fast.stats.scan_mode,'git');
 assert.equal(slow.stats.scan_mode,'walk');
 assert.equal(fast.rules_sha256,slow.rules_sha256);
 assert.deepEqual([...fast.files.keys()].sort(),[...slow.files.keys()].sort());
 assert.deepEqual([...fast.files.keys()].sort(),['src/app.ts','src/nested/util.ts','src/untracked.ts']);
 for(const [name,val] of fast.files){
  assert.equal(contentHash(val),contentHash(slow.files.get(name)));
 }
 assert.equal(fast.bytes,slow.bytes);
 assert.deepEqual(fast.restricted,slow.restricted);

 // Verify zero index pollution, zero lock file, and hostile fsmonitor never ran!
 const indexAfter=fs.statSync(path.join(repo,'.git','index'),{bigint:true});
 assert.equal(indexAfter.mtimeNs,indexBefore.mtimeNs);
 assert.equal(indexAfter.size,indexBefore.size);
 assert.equal(fs.existsSync(path.join(repo,'.git','index.lock')),false);
 assert.equal(fs.existsSync(marker),false);

 // Env escape hatch RELAY_GIT_FAST_SCAN=0 forces walk
 const prevEnv=process.env.RELAY_GIT_FAST_SCAN;
 process.env.RELAY_GIT_FAST_SCAN='0';
 try{
  assert.equal(probeGitFiles(repo),undefined);
  assert.equal(readProjectSource(repo,{excludePrivate:true}).stats.scan_mode,'walk');
 }finally{
  if(prevEnv===undefined)delete process.env.RELAY_GIT_FAST_SCAN;
  else process.env.RELAY_GIT_FAST_SCAN=prevEnv;
 }

 // Negation in .gitignore transparently falls back to walk with identical output
 fs.writeFileSync(path.join(repo,'.gitignore'),'dist/\n!dist/keep.txt\n');
 fs.writeFileSync(path.join(repo,'dist','keep.txt'),'keep\n');
 const negFast=readProjectSource(repo,{excludePrivate:true,gitFastScan:true});
 const negSlow=readProjectSource(repo,{excludePrivate:true,gitFastScan:false});
 assert.equal(negFast.stats.scan_mode,'walk');
 assert.equal(negFast.rules_sha256,negSlow.rules_sha256);
 assert.deepEqual([...negFast.files.keys()].sort(),[...negSlow.files.keys()].sort());

 // Non-git directory and .git pointer file cleanly return undefined / fall back to walk
 const plain=fs.mkdtempSync(path.join(path.dirname(f.tmp),'non-git-'));
 t.after(()=>fs.rmSync(plain,{recursive:true,force:true}));
 fs.writeFileSync(path.join(plain,'a.ts'),'export const a = 1;\n');
 assert.equal(probeGitFiles(plain),undefined);
 assert.equal(readProjectSource(plain).stats.scan_mode,'walk');

 fs.writeFileSync(path.join(plain,'.git'),'gitdir: ../somewhere\n');
 assert.equal(probeGitFiles(plain),undefined);
});
