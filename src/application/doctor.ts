import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {inspectBox} from '../box.js';
import {dataRoot,root,state,storageSettings} from '../config/paths.js';
import {config,profileIssue,reason} from '../policy.js';
import {activeSandboxDriver} from '../sandbox/registry.js';
import {diskUsage} from './disk.js';

function fileHash(file:string){
 try{
  const st=fs.lstatSync(file);
  if(!st.isFile()||st.isSymbolicLink())return null;
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
 }catch{return null}
}

function releaseVersion(){
 try{
  const manifest=JSON.parse(fs.readFileSync(path.join(root,'.codex-plugin','plugin.json'),'utf8'));
  if(typeof manifest?.version==='string'&&manifest.version)return manifest.version;
 }catch{}
 return '2.6.0';
}

 export async function doctorReport(options:{sandbox?:boolean}={}){
 const version=releaseVersion();
 const nodeMajor=Number(process.versions.node.split('.')[0]);
 const nodeOk=Number.isSafeInteger(nodeMajor)&&nodeMajor>=24;
 let storageOk=true;
 let storageInfo:Record<string,unknown>;
 try{
  const disk=diskUsage();
  storageInfo={
   ok:true,
   state_dir:state,
   data_root:dataRoot,
   fallback:storageSettings().fallback??null,
   total_bytes:disk.total_bytes,
   jobs_count:disk.jobs_count,
   assets_count:disk.assets_count,
   orphan_assets_count:disk.orphan_assets_count,
   disk_free_bytes:disk.disk_free_bytes
  };
 }catch(e){
  storageOk=false;
  storageInfo={ok:false,error:reason(e),state_dir:state,data_root:dataRoot};
 }
 const providers=Object.keys(config.providers);
 const profiles={ok:!profileIssue,issue:profileIssue??null,provider_count:providers.length,providers};

 const driver=activeSandboxDriver();
 let sandbox:Record<string,unknown>;
 if(options.sandbox===false){
  sandbox={skipped:true,driver:driver.id,capabilities:driver.capabilities};
 }else{
  try{
   const result=await inspectBox(driver) as Record<string,unknown>;
   sandbox={skipped:false,driver:driver.id,capabilities:driver.capabilities,...result};
  }catch(e){
   sandbox={skipped:false,ok:false,driver:driver.id,capabilities:driver.capabilities,error:reason(e)};
  }
 }

 const home=os.homedir();
 const currentSkillHash=fileHash(path.join(root,'skills','relay-workers','SKILL.md'));
 const codexDir=path.join(process.env.CODEX_HOME||path.join(home,'.codex'),'plugins','cache','relay-local-v2','relay-workers',version);
 const agDir=path.join(home,'.gemini','config','plugins','relay-workers');
 const checkClient=(dirPath:string)=>{
  const present=fs.existsSync(dirPath);
  const skillHash=present?fileHash(path.join(dirPath,'skills','relay-workers','SKILL.md')):null;
  return {present,skill_synced:!!(present&&currentSkillHash&&skillHash===currentSkillHash)};
 };
 const clients={
  codex:checkClient(codexDir),
  antigravity:checkClient(agDir)
 };

 const sandboxHealthy=sandbox.skipped===true||sandbox.ok!==false&&sandbox.available!==false;
 return {
  healthy:nodeOk&&storageOk&&profiles.ok&&sandboxHealthy,
  version,
  runtime:{node:process.versions.node,node_ok:nodeOk,platform:process.platform,sandbox_driver:driver.id},
  storage:storageInfo,
  profiles,
  sandbox,
  clients
 };
}
