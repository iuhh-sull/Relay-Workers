// PLAN §10.10. Read completed QA traces, never start or overwrite their runners.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {reports,sha} from './fixture.mjs';
import {load} from './drivers.mjs';
import {sampleTasks,seed} from './quality-tasks.mjs';

const quotas={http:250,sse:250,tools:200,race:200,crash:150,compression:150,
  privacy:100,config:100,messages:100,handoff:300,continuity:200};
const hash=/^[a-f0-9]{64}$/;
const count=(rows,predicate)=>rows.filter(predicate).length;
function source(data,raw,current){
  assert.match(data.bundle,hash);
  assert.equal(new Date(data.utc).toISOString(),data.utc);
  assert.match(data.node,/^v\d+\.\d+\.\d+$/);
  return {node:data.node,utc:data.utc,seed:data.seed,bundle:data.bundle,sha256:sha(raw),currentBundle:current,
    sameBundle:data.bundle===current};
}

// Only these transport.mjs variants assert a failed attempt followed by success.
// Safe stops (quota, cancellation, duplicates, etc.) have their own assertions.
const recoverableSse=['eof','json','utf8','interrupt','failed','error','tool-half','done-only'];
const recoverableHttp=new Map([[2,'503-billing'],[5,'503-site'],[6,'429-rate'],[7,'429-concurrency'],
  [13,'503-upstream'],[14,'503-capacity'],[15,'504-site']]);
function timings(rows){
  const ms=rows.map(x=>x.virtualMs).sort((a,b)=>a-b);
  assert.ok(ms.length>0&&ms.every(x=>Number.isSafeInteger(x)&&x>0));
  const rank=p=>ms[Math.ceil(ms.length*p)-1];
  return {samples:ms.length,recovered:count(rows,x=>x.ok),p50:rank(.50),p95:rank(.95),max:ms.at(-1)};
}
export function matrix(raw,trace,current){
  const m=JSON.parse(raw);
  assert.equal(m.seed,'relay-v2:20261215');
  assert.equal(m.complete,true,'故障矩阵仍未完成');
  assert.equal(m.traceSha256,sha(trace),'矩阵与明细不匹配');
  assert.deepEqual([m.passed,m.failed],[2000,0]);
  const rows=trace.trimEnd().split('\n').map(line=>JSON.parse(line));
  const byKey=new Map(rows.map(row=>[row.key,row]));
  assert.deepEqual([rows.length,byKey.size],[2000,2000]);
  const sse=[],http=[];
  for(const [name,n] of Object.entries(quotas)){
    assert.deepEqual(m.cases[name],{required:n,passed:n});
    const cases={};
    for(let i=0;i<n;i++){
      const key=name+'-'+i,x=byKey.get(key);
      assert.ok(x?.ok===true&&x.seed===sha(m.seed+':'+key).slice(0,8),key);
      assert.match(x.variant,/^[a-z0-9-]+$/);
      cases[x.variant]=(cases[x.variant]??0)+1;
      if(name==='sse'&&i%10<8){
        assert.equal(x.variant,recoverableSse[i%10]);
        sse.push(x);
      }
      if(name==='http'&&recoverableHttp.has(i%16)){
        const prefix=recoverableHttp.get(i%16)+'-retry-after';
        assert.ok(x.variant===prefix||x.variant===prefix+'-ms',key);
        http.push(x);
      }
    }
    assert.deepEqual(m.coverage[name],cases);
  }
  return {...source(m,raw,current),traceSha256:m.traceSha256,rows:rows.length,sse:timings(sse),http:timings(http)};
}

export function continuous(raw,current){
  const c=JSON.parse(raw);
  assert.equal(c.seed,'relay-v2:1000:20261215');
  assert.equal(c.pass,true,'连续任务仍未完成');
  assert.deepEqual([c.interactions,c.cycles.length,c.boundaries.length],[1000,200,11]);
  let attempts=0,generation=0;
  const retries=[],takeovers=[],reloads=[];
  for(let i=1;i<=200;i++){
    const row=c.cycles[i-1];
    if(i%37===0)takeovers.push(i);
    if(i%47===0)reloads.push(i);
    if(i===1||i%23===0||i===199){
      for(const phase of ['before-tools','after-tools'])retries.push({cycle:i,phase,status:503});
      attempts+=2;
    }
    attempts+=2;
    if(i%18===0){
      const boundary=c.boundaries[i/18-1];
      const handoff=i%54===0;
      assert.deepEqual([boundary.position,boundary.cycle,boundary.status],[i*5,i,handoff?'handoff':'compacted']);
      assert.match(boundary.checkpoint,hash);
      if(handoff)assert.equal(boundary.handoff.generation,++generation);
      attempts++;
    }
    assert.deepEqual(row.slice(0,5),[i,5*i,attempts,2*i,generation]);
    assert.match(row[5],hash);
  }
  assert.deepEqual(c.retries,retries);
  assert.equal(new Set(c.cycles.map(row=>row[5])).size,200);
  assert.deepEqual(c.takeovers,takeovers);
  assert.deepEqual(c.reloads,reloads);
  const m=c.meter;
  assert.deepEqual([m.turns,m.attempts,m.retries,m.tools,m.compactions,m.handoffs],[411,attempts,retries.length,400,8,3]);
  assert.deepEqual([m.input,m.output,m.used],[8400,3200,11600]);
  assert.deepEqual([c.artifact.verified,c.artifact.code,c.artifact.sha256],[true,0,c.cycles.at(-1)[5]]);
  for(const k of ['digest','tests_sha256','manifest_sha256','patch_sha256','result_sha256'])assert.match(c.artifact[k],hash);
  // continuous.mjs asserts !executed.has(id) before every execution, then
  // executed.size === 400 before setting pass. No per-tool IDs are published.
  return {...source(c,raw,current),cycles:c.cycles.length,tools:m.tools,duplicates:m.tools-2*c.cycles.length,
    takeovers:c.takeovers.length,failedAttempts:c.retries.length,responseAttempts:m.attempts-c.boundaries.length,
    input:m.input,output:m.output,used:m.used,artifactSha256:c.artifact.sha256};
}

export function aggregate(tasks){
  const defective=tasks.filter(t=>t.defect);
  const retained=tasks.flatMap(t=>t.retained);
  return {samples:tasks.length,firstPass:count(tasks,t=>t.reviews[0].verified),
    finalPass:count(tasks,t=>t.reviews.at(-1).verified),
    detected:count(defective,t=>!t.reviews[0].verified),injected:defective.length,
    rework:tasks.reduce((sum,t)=>sum+t.reviews.length-1,0),
    facts:retained.length,retained:count(retained,Boolean)};
}

const ratio=(n,d)=>d?n+' / '+d+'（'+Number((100*n/d).toFixed(2))+'%）':'未知';
export function markdown({matrix:m,continuous:c,controls:t}){
  const a=t.totals;
  const time=x=>[x.p50,x.p95,x.max].join(' / ')+' ms';
  const labels={'wrong-line':'遗漏正文','no-start':'缺少测试开始回执','extra-file':'超出文件范围','skipped':'全部测试跳过'};
  const row=(name,x)=>'| '+name+' | '+x.utc+' | '+x.node+' | '+(x.sameBundle?'一致':'历史版本')+' | `'+x.bundle+'` |';
  return `# Relay Workers 2.0 离线效果报告

仅衡量本地合成任务和程序断言。真实模型回答质量、真实用户干预、跨助手审查能力、实际费用和线上恢复耗时均为未知。以下数字不能代表发布验收或实际成功概率。

${!c.sameBundle||!m.sameBundle?'**含历史结果。** 部分输入与本次加载的源码组合不同。请分开阅读各组，不能作为当前版本的整体验证。':'矩阵和连续任务分别与本轮对应的源码组合匹配。'}

## 固定样本与指标

| 计划指标 | 观测值 | 口径及限制 |
|---|---|---|
| 首次完成率 | ${ratio(a.firstPass,a.samples)} | 第一稿通过的任务数 / 固定任务数。四份首稿预设缺陷，比例由样本设计决定 |
| 独立验收通过率 | ${ratio(a.finalPass,a.samples)} | 最终稿通过的任务数 / 固定任务数。每稿由独立 Node 测试进程和产品审核模块核验，未代替本人接受 |
| 恢复成功率 | HTTP ${ratio(m.http.recovered,m.http.samples)}，SSE ${ratio(m.sse.recovered,m.sse.samples)} | 各组成功恢复 / 预期可重试样本。HTTP 要求第二次成功，SSE 还要求仅提交一次。排除目录探测、主动停止、额度耗尽和重复工具等场景 |
| 重复工具执行次数 | ${c.duplicates} 次 / ${c.tools} 次 | 连续任务逐次断言调用编号唯一，每周期一写一读。限合成执行器，相同意图使用新编号无法据此判断 |
| 用户干预次数 | ${c.takeovers} 次模拟接管 / ${c.cycles} 周期 | 连续任务每 37 个周期执行一次租约接管及归还。是否必须由真人介入未知 |
| 压缩后事实保留率 | ${ratio(a.retained,a.facts)} | 8 次模拟压缩，每次 3 条独立要求。重开存储后须在事实表、任务要求列表和交接正文中同时找回。未测模型对摘要的理解 |
| 无效请求比例 | ${ratio(c.failedAttempts,c.responseAttempts)} | 连续任务中未产生可提交响应的注入 503 次数 / 响应请求尝试。排除 11 次压缩，不代表可避免的费用浪费 |
| 平均任务估算成本 | 金额未知 | 连续任务共 1 个，模拟上报 ${c.input} 输入和 ${c.output} 输出，合计 ${c.used} Token。无可靠单价、缓存或失败请求计费依据 |
| 审查发现问题率 | ${ratio(a.detected,a.injected)} | 准确拒绝的首稿 / 注入缺陷的首稿。仅计预设问题，不推断真实审查召回率 |
| 返工次数 | ${a.rework} 次 / ${a.samples} 个任务 | 首稿之后的修正提交次数。脚本提供修正内容，每稿独立留存并复验 |
| 恢复耗时 | HTTP ${time(m.http)}，SSE ${time(m.sse)} | 各组成功样本的 P50 / P95 / 最大值。按从小到大第 ⌈样本量 × 分位数⌉ 项计算。模拟时钟记录退避和等待，不含现实网络延时 |

## 首稿与复验

| 固定任务 | 注入条件 | 首稿退出码 | 首稿核验 | 复验 | 压缩后保留 |
|---|---|---|---|---|---|
${t.tasks.map(({name,defect,reviews:r,retained:f})=>
  '| '+[name,labels[defect]??'正常',r[0].code,r[0].verified?'通过':'拒绝',r.length===1?'无需':r[1].verified?'通过':'拒绝',ratio(count(f,Boolean),f.length)].join(' | ')+' |').join('\n')}

## 证据范围

| 数据集 | 运行开始 UTC | Node | 本次源码组合 | 测试模块 SHA-256 |
|---|---|---|---|---|
${row('故障矩阵',m)}
${row('连续任务',c)}
${row('固定任务',t)}

矩阵使用 ${m.rows} 行明细，仅选取 transport.mjs 明确断言先失败后恢复的分组。连续任务为单次 1,000 项交互，依据 continuous.mjs 完整通过前的断言。报告要求两个输入均已完整通过，不能用于推算跨批次失败率。模块指纹只涵盖各测试实际打包的源码。

从项目根目录执行 \`node test/qa/quality.mjs --current\` 可要求来源匹配。相邻 JSON 保存种子、输入摘要、原始计数和逐稿结论。未记录真实任务内容或用户数据。
`;
}

export async function run(strict){
  const read=file=>fs.readFileSync(path.join(reports,file),'utf8');
  const mRaw=read('matrix.json'),trace=read('matrix.jsonl'),cRaw=read('continuous.json');
  const base=await load();
  base.close();
  const m=matrix(mRaw,trace,base.sha256);
  const env=await load(true,true);
  try{
    const c=continuous(cRaw,env.sha256);
    if(strict)assert.ok(m.sameBundle&&c.sameBundle,'历史输入与当前源码组合不同，请复跑矩阵和连续任务');
    const utc=new Date().toISOString();
    const tasks=await sampleTasks(env);
    const files=['quality','quality-tasks','fixture','drivers','contexts','evidence','matrix','transport','continuous'];
    const scripts=Object.fromEntries(files.map(name=>[name+'.mjs',sha(fs.readFileSync(path.join(import.meta.dirname,name+'.mjs')))]));
    const report={schema:1,synthetic:true,realModel:null,humanInterventions:null,cost:null,wallClockRecoveryMs:null,scripts,
      matrix:m,continuous:c,controls:{seed,utc,node:process.version,bundle:env.sha256,sameBundle:true,totals:aggregate(tasks),tasks}};
    const dir=path.join(reports,'../benchmarks');
    fs.mkdirSync(dir,{recursive:true});
    const name='quality-'+utc.replaceAll(':','-');
    const data=JSON.stringify(report,null,2)+'\n';
    const doc=markdown(report);
    fs.writeFileSync(path.join(dir,name+'.json'),data,{flag:'wx'});
    fs.writeFileSync(path.join(dir,name+'.md'),doc,{flag:'wx'});
    console.log(doc);
    console.log('development/benchmarks/'+name+'.{json,md}');
    console.log('JSON SHA-256',sha(data),'Markdown SHA-256',sha(doc));
  }finally{env.close()}
}

if(import.meta.main){
  const args=process.argv.slice(2);
  assert.ok(!args.length||args.length===1&&args[0]==='--current','用法 node test/qa/quality.mjs [--current]');
  await run(args.includes('--current'));
}
