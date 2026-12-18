import {fail} from '../core/errors.js';

export type Grid={rows:number,cols:number};
export function dimensions(q:Grid):Grid{
 if(!Number.isInteger(q?.rows)||!Number.isInteger(q?.cols))fail('终端尺寸无效');
 return {rows:Math.max(10,Math.min(q.rows,200)),cols:Math.max(30,Math.min(q.cols,400))};
}

// The PTY has a single grid. A visible viewer can supply the preferred
// geometry while nobody controls it. Focus wins over a background resize.
// No input lease, keyboard access or activity timestamp is created here.
export class Viewports {
 private windows=new Map<object,Grid>();
 private active?:object;
 private fallback?:{grid:Grid,expires:number};
 private last={rows:34,cols:102};
 update(client:object,q:Grid&{focused?:boolean}){
  this.windows.set(client,dimensions(q));
  if(!this.active||q.focused===true)this.active=client;
 }
 remove(client:object){
  this.windows.delete(client);
  if(this.active===client)this.active=this.windows.keys().next().value;
 }
 poll(q:Grid&{focused?:boolean}){
  if(q.focused===true||!this.fallback||this.fallback.expires<Date.now())
   this.fallback={grid:dimensions(q),expires:Date.now()+3000};
 }
 control(q:Grid){this.last=dimensions(q)}
 current(controlled:boolean){
  if(!controlled){
   const next=this.active?this.windows.get(this.active):
    this.fallback&&this.fallback.expires>Date.now()?this.fallback.grid:undefined;
   if(next)this.last=next;
  }
  return this.last;
 }
}
