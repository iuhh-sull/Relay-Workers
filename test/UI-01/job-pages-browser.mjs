// Run after building. This exercises the packaged app against its own local
// demo only. RELAY_TEST_PLUGIN selects an isolated build.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {sandbox,desk,until} from '../demo/helpers.mjs';

test('连续新建任务后保留已选任务、草稿和历史，追加分页不因固定行跳过记录',{timeout:65000},async t=>{
 const env=sandbox(t);
 Object.assign(process.env,env.env);
 const {base,post}=await desk(t,env);
 let sequence=0;
 const create=async n=>{
  for(let i=0;i<n;i++){
   const {id}=await post('new',{task:'历史条目 '+(++sequence),provider:'xingchi'});
   await post('cancel',{id});
  }
 };
 await create(134);
 const {id}=await post('new',{task:'仅供本机长任务列表回归演练。'.repeat(140)+' 3 5 7',provider:'xingchi'});
 const detail=()=>post('detail',{id});
 const initial=await detail();
 await post('confirm',{id,revision:initial.revision});
 const answered=await until(async()=>{const d=await detail();return d.status==='answered'&&d});
 const packages=path.resolve('development/tools/browser/node_modules');
 const {default:binary}=await import(path.join(packages,'@sparticuz/chromium/build/esm/index.js'));
 const {chromium}=await import(path.join(packages,'playwright-core/index.mjs'));
 const args=binary.args.filter(x=>!/(disable-web-security|disable-site-isolation|disable-features|allow-running-insecure-content)/.test(x));
 const browser=await chromium.launch({executablePath:await binary.executablePath(),headless:true,args,env:env.env});
 t.after(()=>browser.close());
 const context=await browser.newContext({locale:'zh-CN',viewport:{width:1280,height:820},serviceWorkers:'block'});
 context.setDefaultTimeout(6000);
 let issue;
 const offsets=[];
 await context.route('**/*',route=>{
  const req=route.request();
  if(!req.url().startsWith(base)){issue='已拦截非演练请求';return route.abort()}
  if(req.url()===base+'list')offsets.push(req.postDataJSON().offset);
  return route.continue();
 });
 const page=await context.newPage();
 page.on('pageerror',err=>{issue=err.message});
 const see=(selector,hasText)=>page.locator(selector).filter({hasText}).first().waitFor();
 const loaded=n=>see('#loaded',new RegExp('已加载 '+n+'$'));
 const pick=async name=>{
  await page.fill('#query',name);
  await page.locator('#jobs [data-arg="'+name+'"]').click();
 };
 await page.goto(base+'#'+id);
 await see('#connection','实时');
 await see('#content','合计 15');
 await loaded(60);
 const draft='尚未发送的要求';
 await page.fill('#message',draft);
 const top=await page.locator('#content').evaluate(el=>{el.scrollTop=130;return el.scrollTop});
 assert.ok(top>0);
 await create(85);
 const rows=(await post('list',{offset:0,limit:120})).jobs;
 assert.equal(rows[85].id,id);
 await see('#jobs [data-arg="'+rows[0].id+'"]','历史条目');
 await loaded(61);
 assert.equal(await page.inputValue('#message'),draft);
 await pick(rows[0].id);
 await see('#identity','已取消');
 assert.equal(await page.inputValue('#message'),'');
 await page.click('#connection');
 await loaded(61);
 await pick(id);
 await see('#content','合计 15');
 assert.equal(await page.inputValue('#message'),draft);
 assert.equal(await page.locator('#content').evaluate(el=>el.scrollTop),top);
 await page.fill('#query','');
 await page.click('#more');
 await loaded(120);
 await page.click('#more');
 await loaded(180);
 await page.click('#more');
 await loaded(220);
 assert.deepEqual(offsets.filter(offset=>offset>0),[60,120,180]);
 assert.ok(await page.locator('#jobs .job').count()<30);
 await create(10);
 await loaded(230);
 await page.fill('#query',rows.at(-1).id);
 await see('#jobs','历史条目');
 assert.equal(await page.inputValue('#message'),draft);
 const final=await detail();
 assert.equal(final.event,answered.event);
 assert.equal(final.reply,1);
 assert.deepEqual(final.queue,[]);
 assert.equal(issue,undefined);
 await post('close',{id});
 await until(async()=>!(await detail()).live);
 t.diagnostic('Chromium '+browser.version()+' · 230 个任务 · 翻页位置 60 / 120 / 180 · 草稿未发送');
});
