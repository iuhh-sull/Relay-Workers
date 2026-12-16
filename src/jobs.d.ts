declare module 'codex-subagent-mcp/build/jobs.js' {
 export class JobRegistry {
 constructor(options:{maxRunningJobs:number;retentionMs:number;maxFinishedJobs:number});
 start(input:{model:string;reasoningEffort:string|null;controller:AbortController;run:(hooks:{onEvent:(e:object,s:string)=>void})=>Promise<unknown>}):string;
 cancelAll():void;
 }
}
