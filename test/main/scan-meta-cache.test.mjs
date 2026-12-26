import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {testTemp} from '../temp.mjs';
import {fixture} from '../qa/fixture.mjs';

test('ScanMetaCache: 持久化元数据指纹跨重启命中、baseHashes 增量同步零读盘、2s racy/整秒拒信与同长篡改兜底',async t=>{
 const f=await fixture(`
  export {readProjectSource,projectDirectory} from './src/permissions/project-source.ts';
  export {eligibleMetaStat} from './src/permissions/scan-index.ts';
  export {writeSnapshot} from './src/permissions/input-snapshot.ts';
  export {closeStorage} from './src/storage/database.ts';
  export {contentHash} from './src/permissions/file-content.ts';
 `);
 t.after(f.close);
 const {readProjectSource,projectDirectory,eligibleMetaStat,writeSnapshot,store,closeStorage,contentHash}=f.api;

 const proj=testTemp('scan-meta-proj-');
 t.after(()=>fs.rmSync(proj,{recursive:true,force:true}));

 const stableFile=path.join(proj,'stable.ts');
 const changedFile=path.join(proj,'changed.ts');
 const racyFile=path.join(proj,'racy.ts');
 const coarseFile=path.join(proj,'coarse.ts');
 fs.writeFileSync(stableFile,'export const stable = 42;\n');
 fs.writeFileSync(changedFile,'export const v = 1;\n');
 fs.writeFileSync(racyFile,'export const fresh = true;\n');
 fs.writeFileSync(coarseFile,'export const wholeSec = 1;\n');

 // Set stable/changed to 10s ago with non-zero sub-second fraction (passes 2s racy & non-whole-sec guard)
 const tenSecAgo=Date.now()/1000-10.321;
 fs.utimesSync(stableFile,tenSecAgo,tenSecAgo);
 fs.utimesSync(changedFile,tenSecAgo,tenSecAgo);
 // Set coarseFile to exact whole second (must be REJECTED by eligibleMetaStat!)
 const exactSec=Math.floor(Date.now()/1000)-20;
 fs.utimesSync(coarseFile,exactSec,exactSec);
 // racyFile keeps current mtime (< 2s ago -> must NOT be cached/reused)

 assert.equal(eligibleMetaStat(fs.lstatSync(stableFile,{bigint:true})),true);
 assert.equal(eligibleMetaStat(fs.lstatSync(coarseFile,{bigint:true})),false);
 assert.equal(eligibleMetaStat(fs.lstatSync(racyFile,{bigint:true})),false);

 // Initialize store and do first scoped scan (cold -> populates scan-meta:1:* buckets)
 store();
 const {id}=projectDirectory(proj);
 const first=readProjectSource(proj,{expectedIdentity:id,excludePrivate:false});
 assert.equal(first.files.size,4);
 assert.equal(Buffer.isBuffer(first.files.get('stable.ts')),true);
 assert.ok(first.stats.read_bytes>0);

 // Simulate full worker idle restart (closes SQLite + wipes in-memory scan-index watches & buffers)
 closeStorage();
 store();

 // Build baseHashes from first scan and modify changedFile only
 const base=new Map([...first.files].map(([k,v])=>[k,{length:v.length,sha256:contentHash(v),text:true,chunks:()=>[]}]));
 fs.writeFileSync(changedFile,'export const v = 2;\n');
 const eightSecAgo=Date.now()/1000-8.654;
 fs.utimesSync(changedFile,eightSecAgo,eightSecAgo);

 // Second scan with baseHashes: stable.ts MUST hit scan-meta and skip disk read completely!
 const second=readProjectSource(proj,{expectedIdentity:id,excludePrivate:false,baseHashes:base});
 assert.equal(second.stats.meta_hits,1);
 assert.equal(Buffer.isBuffer(second.files.get('stable.ts')),false); // lazy StreamFile!
 assert.equal(second.files.get('stable.ts').sha256,contentHash(first.files.get('stable.ts')));
 assert.equal(Buffer.isBuffer(second.files.get('changed.ts')),true); // modified -> re-read!
 assert.equal(Buffer.isBuffer(second.files.get('racy.ts')),true);    // within 2s racy -> re-read!
 assert.equal(Buffer.isBuffer(second.files.get('coarse.ts')),true);  // whole-second mtime -> re-read!
 // Only changed + racy + coarse bytes were read from disk (stable.ts skipped!)
 const expectedRead=fs.statSync(changedFile).size+fs.statSync(racyFile).size+fs.statSync(coarseFile).size;
 assert.equal(second.stats.read_bytes,expectedRead);
 assert.equal(second.stats.reused_bytes,fs.statSync(stableFile).size);

 // Online tampering safety net: if someone overwrites stable.ts with same length AND restores exact old mtime
 // (impossible via normal edits, simulating malicious clock rollback), writeSnapshot MUST catch SHA mismatch!
 const lazyScan=readProjectSource(proj,{expectedIdentity:id,excludePrivate:false,lazyMeta:true});
 assert.equal(Buffer.isBuffer(lazyScan.files.get('stable.ts')),false);
 const origStat=fs.statSync(stableFile);
 fs.writeFileSync(stableFile,'export const stable = 99;\n'); // exact same byte length!
 fs.utimesSync(stableFile,origStat.atime,origStat.mtime);
 const snapPath=path.join(proj,'.snap-'+randomUUID());
 t.after(()=>fs.rmSync(snapPath,{force:true}));
 assert.throws(()=>writeSnapshot(snapPath,randomUUID(),lazyScan.files,store().vault,true),/变化/);
});
