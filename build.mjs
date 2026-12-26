import {build} from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

const release=JSON.parse(fs.readFileSync('package.json','utf8')).version;
const source='plugins/relay-workers';
const fixtures=process.argv[2]==='--test-fixtures';
if(process.argv.length>(fixtures?3:2))throw Error('未知构建选项');
const target=fixtures?'dist/relay-workers-test':'dist/relay-workers';
fs.mkdirSync('dist',{recursive:true});
const folder=fs.mkdtempSync('dist/.build-');
const read=file=>fs.readFileSync(file,'utf8');
const json=file=>JSON.parse(read(file));
const out=(file,s)=>{fs.mkdirSync(path.dirname(folder+'/'+file),{recursive:true});fs.writeFileSync(folder+'/'+file,s)};
const copy=(file,fileOut=file)=>out(fileOut,fs.readFileSync(source+'/'+file));
const hash=b=>createHash('sha256').update(b).digest('hex');
// Resolve both adapters at build time. Runtime options cannot change a rehearsal into a live session.
const resolvedAdapters=new Set();
const sourceRoot=fs.realpathSync('src');
const offlineAdapters={name:'offline-adapters',setup(b){
 b.onResolve({filter:/\/(gateway|box)\.js$/},args=>{
  const src=path.resolve(args.resolveDir,args.path);
  if(path.dirname(args.importer)===path.join(sourceRoot,'demo'))return;
  if(path.dirname(src)!==sourceRoot)return;
  resolvedAdapters.add(path.basename(src));
  return {path:path.resolve('src/demo',path.basename(src,'.js')+'.ts')};
 });
}};
try{
 for(const demo of fixtures?[false,true]:[false])await build({entryPoints:['src/main.ts'],outfile:folder+(demo?'/demo.mjs':'/server.mjs'),
 define:{RELAY_REHEARSAL:String(demo)},plugins:demo?[offlineAdapters]:[],
 platform:'node',target:'node24',bundle:true,format:'esm',legalComments:'eof',minify:true,
 banner:{js:"import {createRequire} from 'node:module';import {fileURLToPath as toPath} from 'node:url';import {dirname as dirOf} from 'node:path';const require=createRequire(import.meta.url),__filename=toPath(import.meta.url),__dirname=dirOf(__filename);"}});
 if(fixtures&&!['gateway.js','box.js'].every(name=>resolvedAdapters.has(name)))throw Error('演练适配器不完整');
 await build({entryPoints:['release/clients/index.mjs'],outfile:folder+'/client.mjs',define:{RELAY_REHEARSAL_BUNDLE:String(fixtures)},
 platform:'node',target:'node24',bundle:true,format:'esm',legalComments:'eof',minify:true,
 banner:{js:"import {createRequire} from 'node:module';import {fileURLToPath as toPath} from 'node:url';import {dirname as dirOf} from 'node:path';const require=createRequire(import.meta.url),__filename=toPath(import.meta.url),__dirname=dirOf(__filename);"}});
 await build({entryPoints:['frontend/app.ts'],outfile:folder+'/panel/app.js',platform:'browser',target:'es2022',bundle:true,format:'iife',minify:true});
 out('panel/index.html',read('frontend/index.html'));
 out('panel/style.css',read('node_modules/diff2html/bundles/css/diff2html.min.css')+'\n'+['frontend/style.css','frontend/components/collection.css','frontend/components/recovery-flow.css','frontend/components/task-resources.css'].map(read).join('\n'));
 for(const [src,dest] of [['xterm/lib/xterm.js','terminal.js'],['addon-fit/lib/addon-fit.js','fit.js'],['xterm/css/xterm.css','terminal.css']])out('panel/'+dest,read('node_modules/@xterm/'+src));
 const panelProtocol=Number(/const protocol=(\d+);/.exec(read('src/panel.ts'))?.[1]);
 if(!Number.isSafeInteger(panelProtocol))throw Error('无法确认工作台协议');
 out('modules.json',JSON.stringify({schema:1,core:release,nodeMin:24,protocols:{panel:panelProtocol,client:1},
  modules:{panel:{version:release,requiresCore:release,protocol:panelProtocol},client:{version:release,requiresCore:release,protocol:1}}},null,2)+'\n');
 const plugin=json(source+'/.codex-plugin/plugin.json');
 plugin.version=release;
 plugin.interface.longDescription='按任务限定外部助手的副本、隔离命令和公开搜索权限。支持本人确认、原站续作和成果回收。';
 plugin.interface.displayName='Relay Workers 2.0 · 外部助手';
 out('.codex-plugin/plugin.json',JSON.stringify(plugin,null,2)+'\n');
 const mcp=json(source+'/.mcp.json');
 mcp.mcpServers['relay-workers'].tool_timeout_sec=150;
 out('.mcp.json',JSON.stringify({mcpServers:{'relay-workers-v2':mcp.mcpServers['relay-workers']}},null,2)+'\n');
 out('vault.ps1',read('release/runtime/vault.ps1'));
 copy('open.ps1');
 if(fixtures)out('profiles.json',read('test/fixtures/profiles.json'));else copy('profiles.json');
 for(const name of ['SKILL.md','agents/openai.yaml','references/workspace-cli.md','references/advanced-policy.md','references/full-profile.md'])out('skills/relay-workers/'+name,read('release/skills/relay-workers/'+name));
 for(const name of ['bridge.py','registry.py','client.py','command.py','components.py','install-cli.py','images.py','images-packages.py','render.py','render-cycles.py','gpu-runtime.sh','launch.sh','setup.sh']){
  const file='sandbox/'+name;
  out(file,fs.readFileSync('release/runtime/'+file));
 }
 const notices=[read('release/MAGPIE.md'),'Codex 0.177.4 configuration schema\n'+read('src/config/CODEX-LICENSE.txt')];
 for(const [pkg,metadata] of Object.entries(json('package-lock.json').packages)){
  if(!pkg)continue;
  const l=['LICENSE','LICENSE.md','LICENSE.txt','LICENSE-MIT','License','license','license.md'].find(s=>fs.existsSync(pkg+'/'+s));
  if(l)notices.push(pkg.replace(/^node_modules\//,'')+'\n'+read(pkg+'/'+l))
  // Both packages are built from the same xterm.js commit as @xterm/xterm
  // but their npm archives omit the repository's MIT license file.
  else if(pkg==='node_modules/@xterm/headless'||pkg==='node_modules/@xterm/addon-serialize'){
   const meta=json(pkg+'/package.json');
   if(meta.license!=='MIT'||!meta.commit||meta.commit!==json('node_modules/@xterm/xterm/package.json').commit)
    throw Error('请核对终端组件许可证 '+meta.name);
   notices.push(meta.name+'\n'+read('node_modules/@xterm/xterm/LICENSE'));
  }else if(!metadata.dev&&!metadata.optional){
   throw Error('未找到运行依赖的许可声明 '+pkg);
  }
 }
 out('THIRD-PARTY.txt',notices.join('\n\n'));
 const files=fs.readdirSync(folder,{recursive:true}).sort().filter(p=>fs.statSync(folder+'/'+p).isFile());
 out('SHA256SUMS',files.map(p=>hash(fs.readFileSync(folder+'/'+p))+'  '+p.replaceAll('\\','/')).join('\n')+'\n');
 const backup=folder+'-previous';
 if(fs.existsSync(target)){
  if(!fs.existsSync(target+'/SHA256SUMS')||fs.lstatSync(target).isSymbolicLink())throw Error('非本构建输出，保留原目录');
  fs.renameSync(target,backup);
 }
 try{fs.renameSync(folder,target)}catch(e){if(fs.existsSync(backup))fs.renameSync(backup,target);throw e}
 if(fs.existsSync(backup))fs.rmSync(backup,{recursive:true});
 console.log('Relay Workers '+release+' · '+target+' · '+files.length+' files')
}finally{fs.rmSync(folder,{recursive:true,force:true})}
