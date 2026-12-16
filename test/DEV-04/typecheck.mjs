import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

// TS 7 CLI, no changes to the project configuration. Prefer the actual coordinator.
const dir=fs.mkdtempSync('test/DEV-04/check-');
try{
 const src=path.resolve('src'),cfg=path.resolve(dir,'check.json');
 if(!fs.existsSync('src/context/index.ts')){
  console.log('context/index.ts 缺失，使用测试目录临时合同声明');
  fs.mkdirSync(path.join(dir,'context'));
  fs.writeFileSync(path.join(dir,'context/index.d.ts'),`
   import type {RecordJob} from '../state.js';
   export declare function recordInteractions(r:RecordJob,input:any[],output:any[]):void;
   export declare function shouldRollover(r:RecordJob):boolean;
   export declare function canRollover(r:RecordJob):boolean;
   export declare function completeRollover(r:RecordJob):void;
   export declare function handoffText(r:RecordJob):string;
  `)
 }
 fs.writeFileSync(cfg,JSON.stringify({
  extends:path.resolve('tsconfig.json'),
  compilerOptions:{rootDir:process.cwd(),rootDirs:[src,path.resolve(dir)],noEmit:true},
  include:['attend.ts','box.ts','runtime/**/*.ts','terminal/**/*.ts'].map(f=>src+'/'+f)
 }));
 const result=spawnSync(process.execPath,['node_modules/typescript/bin/tsc','-p',cfg,'--pretty','false'],{stdio:'inherit'});
 process.exitCode=result.status??1
}finally{fs.rmSync(dir,{recursive:true,force:true})}
