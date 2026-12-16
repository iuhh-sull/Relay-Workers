// Offline maintenance check. Only the project's catalog implementation is
// bundled. A candidate is JSON data, never an esbuild input or an AJV schema.
import {build} from 'esbuild';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';

const root=path.resolve(import.meta.dirname,'../..');
const config=path.join(root,'src/config');
const pin={version:'0.177.4',count:106,
 sha256:'0b12ffb2a8b29e3e9b9f92f222690fbe92c566d1c122854932ccfd8d62dc2e8f'};
const digest=data=>createHash('sha256').update(data).digest('hex');
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const usage='node test/main/schema.mjs [本地候选规范.json]';

async function loadCatalog(){
 const buildResult=await build({stdin:{resolveDir:root,contents:
  "export {catalog,compareConfigSchema} from './src/config/catalog.ts';"+
  "export {descriptions} from './src/config/descriptions.ts';"},
  write:false,platform:'node',format:'esm',bundle:true});
 const code=Buffer.from(buildResult.outputFiles[0].contents).toString('base64');
 return import('data:text/javascript;base64,'+code);
}

function readSchema(file){
 if(/^(?:[a-z][a-z0-9+.-]*:\/\/|[\\/]{2})/i.test(file))throw Error('只接受本地规范文件');
 const stat=fs.lstatSync(file);
 if(!stat.isFile()||stat.size>8*1024*1024)throw Error('需要 8 MiB 以内的普通 JSON 文件');
 const bytes=fs.readFileSync(file);
 let schema;
 try{schema=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))}
 catch{throw Error('规范不是有效的 UTF-8 JSON')}
 if(!object(schema?.properties)||('definitions' in schema&&!object(schema.definitions)))
  throw Error('规范需包含 properties 对象，definitions 也应为对象');
 const definitions=schema.definitions??{};
 const missing=new Set();
 let unsupported=0;
 const pending=[schema];
 while(pending.length){
  const node=pending.pop();
  if(Object.hasOwn(node,'$ref')){
   const ref=node.$ref;
   if(typeof ref!=='string'||!/^#\/definitions\/[^/~]+$/.test(ref))unsupported++;
   else if(!Object.hasOwn(definitions,ref.slice('#/definitions/'.length)))missing.add(ref);
  }
  for(const child of Object.values(node))if(child&&typeof child==='object')pending.push(child);
 }
 return {schema,sha256:digest(bytes),missing:[...missing].sort(),unsupported};
}

function changes(before,after){
 const oldKeys=Object.keys(before),newKeys=Object.keys(after);
 return {
  added:newKeys.filter(key=>!Object.hasOwn(before,key)).sort(),
  removed:oldKeys.filter(key=>!Object.hasOwn(after,key)).sort(),
  changed:oldKeys.filter(key=>Object.hasOwn(after,key)&&!isDeepStrictEqual(before[key],after[key])).sort()
 };
}
const hasChanges=diff=>[diff.added,diff.removed,diff.changed].some(list=>list.length);
function rootFields({properties,definitions,...rest}){return rest}

function checkCatalog({items,cliVersion,count,source},descriptions,schema,document){
 const problems=[];
 const names=Object.keys(schema.properties);
 if(count!==pin.count||items.length!==count||!isDeepStrictEqual(names,items.map(i=>i.name)))
  problems.push('目录数量、名称或顺序与固定规范不符');
 if(!isDeepStrictEqual(Object.keys(descriptions).sort(),[...names].sort()))
  problems.push('中文说明与规范键名不一致');
 if(cliVersion!==pin.version||!source.includes('rust-v'+pin.version)||
    !document.includes('codex-'+pin.version+'.json')||!document.includes('共 '+pin.count+' 项'))
  problems.push('版本、来源或文档条目总数不一致');
 const rows=document.split(/\r?\n/).filter(row=>/^\|\s*\d+\s*\|/.test(row));
 if(rows.length!==count)problems.push('兼容表行数不一致');
 const cell=value=>(typeof value==='string'?value:JSON.stringify(value)??'').replaceAll('|','\\|');
 for(const [index,item] of items.entries()){
  const {name,description,type,cliDefault,relayDefault,risk,channels}=item;
  if(!/\p{Script=Han}/u.test(description??'')||description!==descriptions[name]||
     !Array.isArray(item.legal)||!item.legal.length||item.cliVersion!==cliVersion||
     typeof item.hotUpdate!=='boolean'||typeof item.available!=='boolean'||
     cliDefault===undefined||relayDefault===undefined||
     ![type,risk,channels?.interactive,item.runtime,item.inheritance,item.restart,item.evidence]
      .every(value=>typeof value==='string'&&value.trim()))
   problems.push(name+' 目录说明或兼容信息不完整');
  const row='| '+[index+1,name,description,type,cliDefault,relayDefault,risk,channels?.interactive]
   .map(cell).join(' | ')+' |';
  if(row!==rows[index]||Object.keys(channels??{}).length!==1)
   problems.push(name+' 与 COMPATIBILITY.md 不一致');
 }
 return problems;
}

async function run(file){
 const {catalog,compareConfigSchema,descriptions}=await loadCatalog();
 const baseline=readSchema(path.join(config,'codex-'+pin.version+'.json'));
 const schema=baseline.schema;
 const table=fs.readFileSync(path.join(config,'COMPATIBILITY.md'),'utf8');
 const installer=fs.readFileSync(path.join(root,'release/runtime/sandbox/install-cli.py'),'utf8');
 const version=/^VERSION\s*=\s*['"](\d+\.\d+\.\d+)['"]/m.exec(installer)?.[1];
 const current=catalog();
 const problems=checkCatalog(current,descriptions,schema,table);
 if(baseline.sha256!==pin.sha256||baseline.missing.length||baseline.unsupported||
    hasChanges(compareConfigSchema(schema)))problems.push('固定版规范内容、引用或摘要不一致');
 if(version!==pin.version){
  problems.push('隔离 CLI 安装版本与固定规范不同，请核对候选文件后再同步目录和清单');
  const next=path.join(config,'codex-'+version+'.json');
  if(!file&&version&&fs.existsSync(next))file=next;
 }
 const report={base:current.cliVersion,installerVersion:version??null,count:current.count,
  definitions:Object.keys(schema.definitions).length,sha256:baseline.sha256,problems};
 if(file){
  const candidate=readSchema(file);
  const diff=compareConfigSchema(candidate.schema);
  const definitions=changes(schema.definitions,candidate.schema.definitions??{});
  const root=changes(rootFields(schema),rootFields(candidate.schema));
  report.candidate={sha256:candidate.sha256,count:Object.keys(candidate.schema.properties).length,
   added:diff.added.sort(),removed:diff.removed.sort(),changed:diff.changed.sort(),
   definitions,root,missingReferences:candidate.missing,unsupportedReferences:candidate.unsupported};
  if(hasChanges(diff)||hasChanges(definitions)||hasChanges(root))problems.push('候选规范有差异');
  if(candidate.missing.length||candidate.unsupported)problems.push('候选规范含缺失或不支持的引用');
 }
 console.log(JSON.stringify({ok:problems.length===0,...report},null,file?2:0));
 if(problems.length)process.exitCode=1;
}

const args=process.argv.slice(2);
if(args.length===1&&args[0]==='--help')console.log(usage);
else try{
 if(args.length>1||args[0]?.startsWith('-'))throw Error(usage);
 await run(args[0]);
}catch(error){
 console.error(JSON.stringify({ok:false,error:error.code??error.message}));
 process.exitCode=2;
}
