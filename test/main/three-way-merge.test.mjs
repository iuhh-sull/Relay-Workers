import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {analyzeThreeWay} from '../../src/artifacts/three-way.ts';
import {collectionScenario} from '../qa/collection-scenario.mjs';

test('analyzeThreeWay: 非重叠修改自动无冲突三方合并并支持逐块选择',()=>{
 const base=Buffer.from('line1\nline2\nline3\nline4\nline5\n','utf8');
 const host=Buffer.from('line1-host\nline2\nline3\nline4\nline5\n','utf8');
 const copy=Buffer.from('line1\nline2-copy\nline3\nline4\nline5-copy\n','utf8');

 const res=analyzeThreeWay(base,host,copy);
 assert.equal(res.can_merge,true);
 assert.equal(res.clean,true);
 assert.equal(res.copy_hunks,2);
 assert.equal(res.conflict_hunks,0);
 assert.equal(res.hunks.length,2);

 // Default clean merge applies both copy hunks while keeping host edit on line1.
 assert.equal(res.apply().toString('utf8'),'line1-host\nline2-copy\nline3\nline4\nline5-copy\n');

 // Selective hunk pick: take hunk 1 from copy, keep hunk 2 from host.
 const partial=res.apply({[res.hunks[0].id]:'copy',[res.hunks[1].id]:'host'});
 assert.equal(partial.toString('utf8'),'line1-host\nline2-copy\nline3\nline4\nline5\n');

 // Picking host on all hunks reproduces host byte-for-byte.
 const keepAll=res.apply({[res.hunks[0].id]:'host',[res.hunks[1].id]:'host'});
 assert.equal(keepAll.equals(host),true);
});

test('analyzeThreeWay: 重叠冲突支持 host/copy/both，相同修改自动收敛无冲突',()=>{
 const base=Buffer.from('a\nsep\nb\nc\nd\n','utf8');
 const host=Buffer.from('a-same\nsep\nb-host\nc\nd\n','utf8');
 const copy=Buffer.from('a-same\nsep\nb-copy\nc\nd-copy\n','utf8');

 const res=analyzeThreeWay(base,host,copy);
 assert.equal(res.can_merge,true);
 assert.equal(res.clean,false);
 assert.equal(res.conflict_hunks,1);
 assert.equal(res.copy_hunks,1);

 const conflict=res.hunks.find(h=>h.kind==='conflict');
 const cleanHunk=res.hunks.find(h=>h.kind==='copy');
 assert.ok(conflict&&cleanHunk);

 assert.equal(res.apply({[conflict.id]:'host',[cleanHunk.id]:'copy'}).toString('utf8'),'a-same\nsep\nb-host\nc\nd-copy\n');
 assert.equal(res.apply({[conflict.id]:'copy',[cleanHunk.id]:'copy'}).toString('utf8'),'a-same\nsep\nb-copy\nc\nd-copy\n');
 assert.equal(res.apply({[conflict.id]:'both',[cleanHunk.id]:'host'}).toString('utf8'),'a-same\nsep\nb-host\nb-copy\nc\nd\n');

 // Missing trailing newline on host still separates cleanly on 'both'
 const noEol=analyzeThreeWay(Buffer.from('x'),Buffer.from('x-host'),Buffer.from('x-copy'));
 assert.equal(noEol.can_merge,true);
 assert.equal(noEol.apply({[noEol.hunks[0].id]:'both'}).toString('utf8'),'x-host\nx-copy');

 // UTF-8 BOM preserved and CRLF respected in 'both'
 const bomBuf=Buffer.from('\uFEFFa\r\nb','utf8');
 const bomHost=Buffer.from('\uFEFFa\r\nb-host','utf8');
 const bomCopy=Buffer.from('\uFEFFa\r\nb-copy','utf8');
 const bomRes=analyzeThreeWay(bomBuf,bomHost,bomCopy);
 assert.equal(bomRes.can_merge,true);
 assert.equal(bomRes.apply({[bomRes.hunks[0].id]:'host'}).equals(bomHost),true);
 assert.equal(bomRes.apply({[bomRes.hunks[0].id]:'both'}).toString('utf8'),'\uFEFFa\r\nb-host\r\nb-copy');
});

test('analyzeThreeWay: 拒绝二进制、超大文件与非法 UTF-8',()=>{
 const bin=analyzeThreeWay(Buffer.from('a\n'),Buffer.from('a\n'),Buffer.from([0x61,0x00,0x62]));
 assert.equal(bin.can_merge,false);
 assert.equal(bin.reason,'binary_or_too_large');

 const huge=analyzeThreeWay(null,Buffer.from('a\n'),Buffer.alloc(2*1024*1024+1,0x61));
 assert.equal(huge.can_merge,false);
 assert.equal(huge.reason,'binary_or_too_large');

 const badUtf8=analyzeThreeWay(null,Buffer.from('a\n'),Buffer.from([0xff,0xfe,0xfd]));
 assert.equal(badUtf8.can_merge,false);
 assert.equal(badUtf8.reason,'invalid_utf8');
});

test('localCollection: 冲突文件三方合并预览、逐块写回、状态归零与按批撤销全闭环',async t=>{
 const s=await collectionScenario(t);
 // Initialize multi-line baseline via workspace sync
 await s.refresh('header\nmid\nfooter\n');
 // Host edits header; worker copy edits footer -> conflict on file hash, clean 3-way merge
 s.put('source.py','header-local\nmid\nfooter\n');
 const summary=s.answer(s.id,{'source.py':'header\nmid\nfooter-worker\n'});
 assert.equal(summary.conflicts,1);
 assert.equal(s.host('source.py'),'header-local\nmid\nfooter\n');

 const page=s.inspect();
 const item=page.items.find(x=>x.file==='source.py');
 assert.ok(item?.conflict&&item.host_sha256);

 const preview=s.a.localCollection({
  op:'preview_merge',job_id:s.id,file:'source.py',
  reply:page.reply,manifest:page.manifest,host_sha256:item.host_sha256
 });
 assert.equal(preview.can_merge,true);
 assert.equal(preview.clean,true);
 assert.equal(preview.copy_hunks,1);
 assert.equal(preview.conflict_hunks,0);
 assert.equal(preview.clean_preview,'header-local\nmid\nfooter-worker\n');

 // Applying all 'host' returns unchanged=true without mutating disk
 const noop=s.a.localCollection({
  op:'resolve_merge',job_id:s.id,file:'source.py',
  reply:page.reply,manifest:page.manifest,host_sha256:item.host_sha256,
  confirmed:true,operation_id:randomUUID(),choices:{[preview.hunks[0].id]:'host'}
 });
 assert.equal(noop.unchanged,true);
 assert.equal(s.host('source.py'),'header-local\nmid\nfooter\n');

 // Apply 3-way merge (accept copy hunk)
 const opId=randomUUID();
 const applied=s.a.localCollection({
  op:'resolve_merge',job_id:s.id,file:'source.py',
  reply:page.reply,manifest:page.manifest,host_sha256:item.host_sha256,
  confirmed:true,operation_id:opId,choices:{[preview.hunks[0].id]:'copy'}
 });
 assert.equal(applied.merged,true);
 assert.equal(applied.three_way,true);
 assert.equal(s.host('source.py'),'header-local\nmid\nfooter-worker\n');

 // Inspect now shows merged=1, conflicts=0, and undo batch available
 const after=s.inspect();
 assert.equal(after.conflicts,0);
 assert.equal(after.merged,1);
 assert.ok(after.undo?.batch);

 // Undo cleanly restores pre-merge local file and clears merged state
 const undone=s.undo(after.undo.batch);
 assert.deepEqual(undone.restored,['source.py']);
 assert.equal(s.host('source.py'),'header-local\nmid\nfooter\n');
 const rechecked=s.inspect();
 assert.equal(rechecked.conflicts,1);
 // Subsequent auto-collect must still respect conflict and NOT overwrite host edit
 const recollected=s.a.localCollection({op:'collect',job_id:s.id});
 assert.equal(recollected.conflicts,1);
 assert.equal(s.host('source.py'),'header-local\nmid\nfooter\n');

 // Re-apply 3-way merge, then advance to Reply 2 touching another file:
 // Reply 2 auto-merge must NOT overwrite the 3-way merged host file with old copy!
 const p2=s.inspect();
 const i2=p2.items.find(x=>x.file==='source.py');
 const m2=s.a.localCollection({
  op:'resolve_merge',job_id:s.id,file:'source.py',
  reply:p2.reply,manifest:p2.manifest,host_sha256:i2.host_sha256,
  confirmed:true,operation_id:randomUUID(),choices:{[preview.hunks[0].id]:'copy'}
 });
 assert.equal(m2.merged,true);
 assert.equal(s.host('source.py'),'header-local\nmid\nfooter-worker\n');

 // Reply 2 modifies another file only; source.py stays at old copy content in sandbox
 const r2=s.answer(s.id,{'extra.py':'new-file\n'});
 assert.equal(r2.conflicts,0);
 assert.equal(s.host('source.py'),'header-local\nmid\nfooter-worker\n');
 assert.equal(s.host('extra.py'),'new-file\n');
});

test('keep_local blocks the old worker copy when the IDE restored the base after a three-way merge',async t=>{
 const s=await collectionScenario(t);
 const file='source.py',base='header\nmid\nfooter\n',copy='header\nmid\nworker\n';
 await s.refresh(base);
 s.put(file,'local\nmid\nfooter\n');
 assert.equal(s.answer(s.id,{[file]:copy}).conflicts,1);
 const page=s.inspect(),item=page.items.find(x=>x.file===file);
 const target={job_id:s.id,file,reply:page.reply,manifest:page.manifest,host_sha256:item.host_sha256};
 const preview=s.a.localCollection({op:'preview_merge',...target});
 assert.ok(preview.clean);
 s.a.localCollection({op:'resolve_merge',...target,confirmed:true,operation_id:randomUUID(),
  choices:{[preview.hunks[0].id]:'copy'}});
 assert.equal(s.host(file),'local\nmid\nworker\n');
 const {batch}=s.inspect().undo;

 // The chosen local bytes now match the comparison base but differ from
 // both the pre-merge host and the installed three-way result.
 s.put(file,base);
 const {keepable}=s.undo(batch);
 assert.deepEqual(keepable.map(row=>row.file),[file]);
 const kept=s.a.localCollection({op:'undo',job_id:s.id,batch,confirmed:true,operation_id:randomUUID(),keep_local:keepable});
 assert.deepEqual(kept.kept,[file]);
 s.writes.length=0;
 s.answer(s.id,{'other.py':'independent\n'});
 assert.equal(s.host(file),base);
 assert.deepEqual(s.writes,['other.py']);
 s.a.localCollection({op:'collect',job_id:s.id});
 assert.equal(s.host(file),base);
 assert.deepEqual(s.writes,['other.py']);

 const pending=s.inspect(),held=pending.items.find(x=>x.file===file);
 assert.equal(held.reapply,batch);
 const applied=s.a.localCollection({op:'resolve',job_id:s.id,file,reply:pending.reply,
  manifest:pending.manifest,host_sha256:held.host_sha256,reapply:held.reapply,
  confirmed:true,operation_id:randomUUID()});
 assert.equal(applied.merged,true);
 assert.equal(s.host(file),copy);
 assert.deepEqual(s.writes,['other.py',file]);

 // Matching bytes short-circuit the held check. Force an independent
 // edit so inspection must distinguish a fresh conflict from a hold.
 s.put(file,'new IDE edit\n');
 const current=s.inspect().items.find(x=>x.file===file);
 assert.equal(current.conflict,true);
 assert.equal(current.reapply,undefined);
 assert.ok(!current.undone);
});
