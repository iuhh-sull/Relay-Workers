// Small fixed controls for PLAN §10.10. No model writes or grades the answers.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {server} from './contexts.mjs';
import {options,textItem,user} from './drivers.mjs';
import {ledgerTest} from './evidence.mjs';
import {sha} from './fixture.mjs';

export const defects=['wrong-line','no-start','extra-file','skipped'];
export const seed='relay-v2:quality:1';

async function compress(c,r,requirements,late){
  const {api}=c;
  const input=[];
  // Place the three requirements outside the twelve most recent interactions.
  for(const line of requirements){
    input.push(user(line));
    api.recordInteractions(r,input,Array.from({length:29},(_,i)=>textItem('离线步骤 '+i)));
    api.persist(r);
  }
  assert.equal(r.interactions,90);
  assert.equal(api.shouldRollover(r),true);
  const service=server(c,late?'late':'none');
  const status=await api.compactJob(r,{
    server:service.rpc,threadId:c.tag,signal:new AbortController().signal,allowed:()=>true,
    verify:async receipt=>receipt.threadId===c.tag&&receipt.generation===0&&
      api.readCheckpoint(r.id,r.context.compact.checkpoint).record.interactions===90
  });
  service.check();
  assert.equal(status,'compacted');
  api.closeStorage();
  const saved=api.read(r.id);
  assert.equal(saved.context.window,0);
  assert.equal(saved.context.compact.state,'completed');
  const facts=[];
  for(let page;(page=api.factsSince(r.id,facts.at(-1)?.cursor??0,'interaction')).length;)facts.push(...page);
  const users=facts.filter(x=>x.data.kind==='user').map(x=>x.data.text);
  const prompt=api.handoffText(saved);
  return requirements.map(line=>users.includes(line)&&saved.context.requirements.includes(line)&&prompt.includes(line));
}

function evaluate({api,tmp},id,lines,defect){
  const r=api.read(id);
  const actual=defect==='wrong-line'?lines.slice(1):lines;
  fs.writeFileSync(path.join(tmp,'ledger.txt'),actual.join('\n')+'\n');
  fs.writeFileSync(path.join(tmp,'ledger.test.mjs'),`
    import assert from 'node:assert/strict';
    import test from 'node:test';
    import fs from 'node:fs';
    test${defect==='skipped'?'.skip':''}('逐行核对',()=>{
      assert.equal(fs.readFileSync('ledger.txt','utf8'),${JSON.stringify(lines.join('\n')+'\n')});
    });`);
  const {test,command,evidence}=ledgerTest(tmp);
  assert.equal(test.status,defect==='wrong-line'?1:0,test.stdout);
  const events=defect==='no-start'?evidence.slice(1):evidence;
  const before=api.snapshot(r),after=new Map(before);
  after.set('ledger.txt',fs.readFileSync(path.join(tmp,'ledger.txt')));
  if(defect==='extra-file')after.set('unexpected.txt',Buffer.from('额外文件'));
  r.reply=(r.reply??0)+1;
  r.status='answered';
  r.result={...api.policy.save(id,before,after,r.job,events,r.reply),answer:'已提交',evidence:events};
  api.persist(r);
  const receipt=api.recordReview(id,'verification',[command],['ledger.txt'],'verify-'+r.reply,r.event);
  const review=api.readReview(id,receipt.version);
  assert.equal(receipt.digest,review.digest);
  assert.equal(review.user_accepted,false);
  const digest=sha(after.get('ledger.txt'));
  assert.equal(review.changes.find(x=>x.file==='ledger.txt')?.sha256,digest);
  const [row]=review.tests;
  // Require the intended rejection reason. An unrelated infrastructure error
  // must never count toward defect detection.
  if(defect==='wrong-line')assert.equal(row.summary,'failed');
  if(defect==='no-start')assert.equal(row.matched,false);
  if(defect==='extra-file')assert.ok(review.unverified.includes('超出范围 unexpected.txt'));
  if(defect==='skipped')assert.equal(row.empty_suite,true);
  assert.equal(review.verified,!defect);
  return {reply:r.reply,code:test.status,summary:row.summary,matched:row.matched,
    sha256:digest,verified:review.verified,issues:review.unverified};
}

export async function sampleTasks(env){
  const tasks=[];
  for(const [index,defect] of [...defects.map(()=>null),...defects].entries()){
    const name='ledger-'+(index+1);
    const c=options(env,seed+':'+name);
    const job=c.api.jobInput.parse({task:'按顺序保留三条要求，仅提交 ledger.txt。',classification:'public',
      continuity:{enabled:true,threshold:90},workspace:'isolated-copy',tools:['filesystem'],file_access:'write',provider:'demo',approved_providers:['demo']});
    c.api.validate(job);
    const r=c.api.create(randomUUID(),job,'demo',new Map());
    r.status='running';
    const lines=['保留原始顺序','使用中文标题','保留最后一行'].map(text=>text+' '+c.int(1000,9999));
    const late=index%2===1;
    const retained=await compress(c,r,lines,late);
    assert.ok(retained.every(Boolean),'压缩后有要求缺失');
    const reviews=[evaluate(c,r.id,lines,defect)];
    if(!reviews[0].verified)reviews.push(evaluate(c,r.id,lines,null));
    tasks.push({name,defect,late,retained,reviews});
  }
  return tasks;
}
