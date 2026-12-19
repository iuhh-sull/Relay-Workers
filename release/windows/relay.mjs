// Resolve only this extracted copy, without shell interpolation or a PATH lookup.
import {fileURLToPath} from 'node:url';
const entry=new URL('./plugins/relay-workers/server.mjs',import.meta.url);
try{
 process.argv.splice(1,1,fileURLToPath(entry),'cli');
 await import(entry.href);
}catch{
 console.log(JSON.stringify({code:'CLI_START_FAILED',message:'请使用 Node.js 24 或更新版本，并核对解压目录中的 plugins/relay-workers/server.mjs。'}));
 process.exitCode=1;
}
