import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {checkedFolder,initial,locationFile,markerFile,movedFile,plain,readLocation,space,type Location} from './location.js';

const exists=(file:string)=>!!fs.lstatSync(file,{throwIfNoEntry:false});
const preferred='D:\\CodexWorkersV2';
const databaseNames=['relay.sqlite','gateway-v2.sqlite','connection-monitor.sqlite'];
function inUse(control:string){
 if(['state.key',...databaseNames].some(name=>exists(path.join(control,name))))return true;
 for(const name of ['jobs','inbox','reviewed']){
  const folder=path.join(control,name);
  if(!exists(folder))continue;
  plain(folder,true);
  if(fs.readdirSync(folder).length)return true;
 }
 return false;
}

// Do not create a workspace on a mapped drive, removable volume, or a folder
// shared with other users. Create a private directory on Windows with a DACL
// scoped to the current user. Never change an existing directory's ACL.
function prepareWindowsFolder(folder:string){
 if(folder!==preferred)return false;
 const executable=path.win32.join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
 const script=String.raw`
$ErrorActionPreference='Stop'
$drive=[IO.DriveInfo]::new('D')
if(!$drive.IsReady -or $drive.DriveType -ne 'Fixed'){exit 1}
$user=[Security.Principal.WindowsIdentity]::GetCurrent().User
$target='D:\CodexWorkersV2'
if([IO.Directory]::Exists($target)){
 $info=[IO.DirectoryInfo]::new($target)
 if($info.Attributes -band [IO.FileAttributes]::ReparsePoint){exit 1}
 $acl=$info.GetAccessControl()
 if($acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $user){exit 1}
 foreach($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){
  if($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference -ne $user -and
     $rule.IdentityReference.Value -notin @('S-1-5-18','S-1-5-32-544')){exit 1}
 }
}else{
 $acl=[Security.AccessControl.DirectorySecurity]::new()
 $acl.SetAccessRuleProtection($true,$false)
 $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
 $null=[IO.Directory]::CreateDirectory($target,$acl)
}
`;
 execFileSync(executable,['-NoProfile','-NoLogo','-NonInteractive','-Command',script],{stdio:'ignore',timeout:8000,windowsHide:true});
 return true;
}

// Call only on first Windows startup. Both panel and MCP can start together,
// so re-check the pointer and original store under a cross-process lock.
// The zero-byte lock contains no task data and is released on process exit.
export function firstStorage(control:string,folder=preferred,prepare=prepareWindowsFolder):Location{
 const saved=readLocation(control);
 if(saved!==initial||inUse(control))return saved;
 fs.mkdirSync(control,{recursive:true,mode:0o700});
 plain(control,true);
 const lock=path.join(control,'.storage-setup');
 if(exists(lock))plain(lock);
 const gate=new DatabaseSync(lock,{timeout:12000});
 try{
  gate.exec('BEGIN EXCLUSIVE');
  const active=readLocation(control);
  if(active!==initial||inUse(control))return active;
  const marker=randomUUID();
  const next:Location={...initial,folder,marker};
  let settings:Location={...initial,fallback:'unavailable'};
  const created:string[]=[];
  try{
   if(prepare(folder)){
    plain(folder,true);
    if(fs.readdirSync(folder).length)settings.fallback='occupied';
    else if(space(folder).free_bytes<64*1024*1024)settings.fallback='space';
    else{
     const tag=path.join(folder,markerFile),file=path.join(folder,'relay.sqlite');
     fs.writeFileSync(tag,marker,{flag:'wx',mode:0o600,flush:true});created.push(tag);
     fs.writeFileSync(file,'',{flag:'wx',mode:0o600});created.push(file);
     // Leave a valid empty DB for checkedFolder; the ordinary store() call
     // still creates all schema, task encryption keys and migrations.
     const db=new DatabaseSync(file);
     try{db.exec('PRAGMA user_version=0')}finally{db.close()}
     for(const name of ['jobs','inbox']){
      const dir=path.join(folder,name);
      fs.mkdirSync(dir,{mode:0o700});created.push(dir);
     }
     checkedFolder(control,next);
     settings=next;
    }
   }
  }catch{
   // Clean up only our own initialization artifacts. The target might have
   // changed concurrently. Never remove old files or nonempty directories.
   for(const file of created.reverse()){
    try{if(fs.lstatSync(file).isDirectory())fs.rmdirSync(file);else fs.unlinkSync(file)}catch{}
   }
  }
  const temp=locationFile(control)+'.'+marker+'.tmp';
  try{
   fs.writeFileSync(temp,JSON.stringify(settings),{flag:'wx',mode:0o600,flush:true});
   fs.renameSync(temp,locationFile(control));
  }finally{fs.rmSync(temp,{force:true})}
  if(settings.folder)fs.writeFileSync(path.join(control,movedFile),'storage.json\n',{flag:'wx',mode:0o600,flush:true});
  return settings;
 }finally{gate.close()}
}
