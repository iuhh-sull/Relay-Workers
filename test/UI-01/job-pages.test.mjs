import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';

const {outputFiles:[script]}=await build({entryPoints:['frontend/components/protocol.ts'],
 platform:'browser',target:'es2022',format:'esm',bundle:true,write:false});
const {JobPages,visibleRange}=await import('data:text/javascript;base64,'+Buffer.from(script.contents).toString('base64'));
const rows=(start,n)=>Array.from({length:n},(_,i)=>({id:String(start+i),title:'row '+(start+i)}));
const ids=list=>list.map(r=>r.id);
function fixture(){
 const pages=new JobPages(),pinned=new Set();
 let list=[];
 const receive=(jobs,append=false,hasMore=true)=>{
  list=pages.merge(list,{jobs,hasMore},append,pinned,60);
  assert.equal(list.length,new Set(ids(list)).size);
  return list;
 };
 return {receive,pinned,pages};
}

test('连续 500 次更新只保留首页与当前选择和草稿，附加行不改变下一页偏移',()=>{
 const {receive,pinned,pages}=fixture();
 pinned.add('502');pinned.add('550');
 let list=receive(rows(500,60));
 for(let i=499;i>=0;i--){
  list=receive(rows(i,60));
  assert.ok(list.length<=62);
  assert.equal(pages.offset,60);
  assert.equal(pages.more,true);
 }
 assert.deepEqual(ids(list),[...ids(rows(0,60)),'502','550']);
 pinned.clear();
 assert.deepEqual(ids(receive(rows(0,60))),ids(rows(0,60)));
});

test('显式翻页保留完整历史和新版本，自动刷新不跨过未查看的空档',()=>{
 const {receive,pages}=fixture();
 receive(rows(100,60));
 receive(rows(160,60),true);
 const more=receive(rows(220,13),true,false);
 assert.equal(more.length,133);
 assert.equal(pages.more,false);
 const changed=rows(99,60);
 changed[1].title='updated';
 const head=receive(changed);
 assert.equal(head[1].title,'updated');
 assert.deepEqual(ids(head),ids(rows(99,134)));
 assert.equal(pages.offset,134);
 assert.equal(pages.more,false);
 // A jump of more than one page leaves a real gap, followed by known rows.
 const leap=receive(rows(0,60));
 assert.deepEqual(ids(leap),[...ids(rows(0,60)),...ids(rows(100,133))]);
 assert.equal(pages.offset,60);
 assert.equal(pages.more,true);
 receive(rows(pages.offset,60),true);
 receive(rows(pages.offset,60),true);
 const all=receive(rows(pages.offset,53),true,false);
 assert.deepEqual(ids(all),ids(rows(0,233)));
 assert.equal(pages.offset,233);
 assert.equal(pages.more,false);
});

test('选中行跨过页边界后与后到的正常分页结果合并，顺序和页号不跳项',()=>{
 const {receive,pinned,pages}=fixture();
 pinned.add('88');
 receive(rows(50,60));
 assert.deepEqual(ids(receive(rows(0,60))),[...ids(rows(0,60)),'88']);
 assert.equal(pages.offset,60);
 const page=rows(60,60);
 page[28].title='新状态';
 const all=receive(page,true);
 assert.deepEqual(ids(all),ids(rows(0,120)));
 assert.equal(all[88].title,'新状态');
 assert.equal(pages.offset,120);
});

test('显式加载 10000 条历史后虚拟列表只渲染可见窗口，刷新顺序稳定',()=>{
 const {receive,pages}=fixture();
 const all=rows(0,10000);
 let jobs;
 for(let i=0;i<all.length;i+=60)jobs=receive(all.slice(i,i+60),i>0,i+60<all.length);
 assert.deepEqual(ids(jobs),ids(all));
 const after=receive(rows(-1,60));
 assert.deepEqual(ids(after),ids(rows(-1,10001)));
 assert.equal(pages.offset,10001);
 const {start,end}=visibleRange(after.length,74000,500);
 assert.ok(start<1000&&end>1006&&end-start<20);
});
