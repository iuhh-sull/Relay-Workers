import {build} from 'esbuild';
import fs from 'node:fs';
import assert from 'node:assert/strict';

const entries=['src','frontend'].flatMap(root=>fs.readdirSync(root,{recursive:true})
 .filter(p=>p.endsWith('.ts')&&!p.endsWith('.d.ts')).map(p=>root+'/'+p.replaceAll('\\','/')));
const {metafile:{inputs}}=await build({entryPoints:entries,bundle:true,platform:'node',packages:'external',
 outdir:'dist/check',write:false,format:'esm',metafile:true});
const visited=new Set(),stack=[],edges=[];
for(const file of Object.keys(inputs)){
 if(file.startsWith('src/')||file.startsWith('frontend/'))visit(file);
}
function visit(file){
 assert.ok(!stack.includes(file),'循环依赖 '+[...stack,file].join(' → '));
 if(visited.has(file))return;
 stack.push(file);
 for(const imp of inputs[file].imports){
  const dep=imp.path;
  edges.push([file,dep]);
  if(file.startsWith('frontend/'))assert.ok(!/^(?:node:|src\/)/.test(dep),'工作台跨层依赖 '+dep);
  if(file.startsWith('src/'))assert.ok(!dep.startsWith('frontend/'),'服务端依赖工作台 '+dep);
  if(file.startsWith('src/core/'))assert.ok(!/^(?:node:|src\/(?!core\/))/.test(dep),'核心依赖 '+dep);
  if(file.startsWith('src/storage/'))assert.ok(!/^src\/(?!core\/|config\/paths|storage\/)/.test(dep),'存储反向依赖 '+dep);
  if(/^src\/(?:transport|providers)\//.test(file))assert.ok(!/^src\/(?:state\.|sessions\/|panel\.|application\/|storage\/)/.test(dep),'网关依赖状态写入 '+dep);
  if(!imp.external)visit(dep);
 }
 stack.pop();visited.add(file);
}
console.log('通过模块边界和运行时循环检查',visited.size,'个模块',edges.length,'条依赖');
