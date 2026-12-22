// Bind legacy slots to reserved example domains in a disposable source copy.
// Never patch the real build or load a developer's local provider configuration.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';

const root=path.resolve(import.meta.dirname,'..');
const dir=fs.mkdtempSync(path.join(root,'.relay-test-'));
const mode=process.argv[2];
const digest=value=>createHash('sha256').update(value).digest('hex');
const run=(args,env=process.env)=>execFileSync(process.execPath,args,{cwd:dir,env,stdio:'inherit'});
let failure;
try {
  for(const name of ['src','shared','frontend','release','plugins','test','build.mjs','package.json','package-lock.json','tsconfig.json','LICENSE']){
    fs.cpSync(path.join(root,name),path.join(dir,name),{recursive:true});
  }
  fs.symlinkSync(path.join(root,'node_modules'),path.join(dir,'node_modules'),'junction');
  const read=file=>fs.readFileSync(path.join(dir,file),'utf8');
  const file='src/config/legacy-sites.ts';
  const source=read(file);
  const profiles=JSON.parse(read('test/fixtures/profiles.json')).providers;
  const [start,end]=[source.indexOf('={'),source.indexOf('};')+1];
  const legacy=JSON.parse(source.slice(start+1,end));
  for(const [name,slot] of Object.entries(legacy)){
    const {baseURL}=profiles[name];
    const {hostname}=new URL(baseURL);
    if(!hostname.endsWith('.example.org'))throw Error('Use example domains in test profiles');
    slot.url=digest(baseURL);
    slot.host=digest(hostname);
  }
  fs.writeFileSync(path.join(dir,file),source.slice(0,start+1)+JSON.stringify(legacy)+source.slice(end));
  if(mode==='--build'){
    const dist=path.join(root,'dist');
    fs.mkdirSync(dist,{recursive:true});
    fs.symlinkSync(dist,path.join(dir,'dist'),'junction');
  }
  run(['build.mjs','--test-fixtures']);
  if(mode!=='--build'){
    const patterns=['test/*.test.mjs'];
    if(mode==='--all')patterns.push(...['DEV-*','UI-01','main','qa','demo','clients','transfer','window'].map(s=>'test/'+s+'/*.test.mjs'));
    const tests=fs.globSync(patterns,{cwd:dir}).sort();
    if(!tests.length)throw Error('No tests found');
    run(['--test','--test-concurrency=1',...tests],{...process.env,RELAY_TEST_PLUGIN:path.join(dir,'dist/relay-workers-test')});
  }
} catch(error) {
  failure={error};
  throw error;
} finally {
  // Windows may retain a handle briefly after the build process exits.
  for(let retry=0;retry<=5;retry++){
    try{
      fs.rmSync(dir,{recursive:true,force:true});
      break;
    }catch(error){
      if(process.platform==='win32'&&retry<5&&['EPERM','EBUSY','ENOTEMPTY'].includes(error?.code)){
        await delay(100*(retry+1));
        continue;
      }
      if(failure)throw new AggregateError([failure.error,error],'Test run and cleanup both failed');
      throw error;
    }
  }
}

