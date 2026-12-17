export type ProjectCapacity={files:number,file_mib:number,total_mib:number};
export const MiB=1024*1024;
export const standardCapacity:ProjectCapacity={files:500,file_mib:32,total_mib:64};
export const largeCapacity:ProjectCapacity={files:10000,file_mib:8192,total_mib:16384};
export const maxCapacity:ProjectCapacity={files:20000,file_mib:16384,total_mib:65536};
export const sameCapacity=(a:ProjectCapacity,b:ProjectCapacity)=>
 a.files===b.files&&a.file_mib===b.file_mib&&a.total_mib===b.total_mib;
export const validCapacity=(a:ProjectCapacity)=>a.file_mib<=a.total_mib&&
 (Object.keys(maxCapacity) as (keyof ProjectCapacity)[]).every(k=>Number.isSafeInteger(a[k])&&a[k]>=1&&a[k]<=maxCapacity[k]);
