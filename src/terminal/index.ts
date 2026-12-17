import {randomInt} from 'node:crypto';
import {StringDecoder} from 'node:string_decoder';

export type Control={owner:string,op:'acquire'|'release'|'renew',generation?:number};

/** The owner is a per-page id. Expiry stops writes immediately; grace only reserves acquisition. */
export class ControlLease {
 private locked=false;
 /** Do not grant input in the interval between validating and swapping the PTYs. */
 lockSwitch(){
  if(this.locked||this.controlled())throw Error('终端当前不可切换');
  this.locked=true;
  return ()=>{this.locked=false}
 }
 private owner='';
 private generation=randomInt(1,2**46);
 private expiresAt=0;
 constructor(private now=Date.now,private ttl=15000,private grace=3000){}
 controlled(){return !!this.owner&&this.now()<this.expiresAt+this.grace}
 assert(owner:string,generation:number|undefined){
  if(!this.owner||this.owner!==owner||generation!==this.generation||this.now()>=this.expiresAt)
   throw Error('终端控制权已失效');
 }
 control({owner,op,generation}:Control){
  if(typeof owner!=='string'||!/^[a-zA-Z0-9_:.\-]{1,128}$/.test(owner))throw Error('无效终端标识');
  const now=this.now();
  if(this.locked)throw Error('正在切换终端');
  if(op==='acquire'){
   if(this.controlled()&&this.owner!==owner)throw Error('终端已被其他页面接管');
   if(this.owner!==owner||this.expiresAt<=now)this.generation++;
   this.owner=owner;
  }else{
   this.assert(owner,generation);
   if(op==='release'){this.owner='';this.generation++}
   else if(op!=='renew')throw Error('不支持此控制操作');
  }
  this.expiresAt=this.owner?now+this.ttl:0;
  return {generation:this.generation,expiresAt:this.expiresAt}
 }
}

export class ScreenBuffer {
 private n=0;
 private bytes=0;
 private frames:{n:number,data:string,rows?:number,cols?:number}[]=[];
 private subscribers=new Set<()=>void>();
 subscribe(fn:()=>void){this.subscribers.add(fn);return ()=>this.subscribers.delete(fn)}
 constructor(private maxBytes=2*1024*1024,private maxFrames=512){
  if(!Number.isSafeInteger(maxBytes)||!Number.isSafeInteger(maxFrames)||maxBytes<4||maxFrames<1)throw RangeError()
 }
 protected fullFrame():{data:string,rows:number,cols:number}|undefined{return}
 protected clearFrames(){this.frames=[];this.bytes=0}
 write(b:Buffer,grid?:{rows:number,cols:number}){
  const size=Math.min(32768,Math.floor(this.maxBytes/4)*3);
  for(let i=0;i<b.length;i+=size){
   const data=b.subarray(i,i+size).toString('base64');
   // Replaying cursor movement at the observer's width corrupts TUI menus.
   // Snapshot just the two numbers, never a mutable session or its lease.
   const frame={n:++this.n,data};
   this.frames.push(grid?{...frame,rows:grid.rows,cols:grid.cols}:frame);this.bytes+=data.length;
   while(this.bytes>this.maxBytes||this.frames.length>this.maxFrames)this.bytes-=this.frames.shift()!.data.length;
  }
  for(const fn of this.subscribers){
   try{fn()}catch{this.subscribers.delete(fn)}
  }
 }
 since(after=0){
  if(!Number.isSafeInteger(after)||after<0)throw RangeError();
  const gap=after>this.n||after<this.n-this.frames.length;
  // A late viewer needs the actual display, not hundreds of spinner deltas.
  if(this.n&&(gap||!after&&this.frames.length>12)){
   const frame=this.fullFrame();
   if(frame)return {items:[{n:this.n,...frame}],n:this.n,gap:true,snapshot:true};
  }
  const from=gap?0:this.frames.length-(this.n-after);
  return {items:this.frames.slice(from).map(f=>({...f})),n:this.n,gap}
 }
}

/** Retain CSI screen controls. Discard OSC (including clipboard), DCS, APC, PM and SOS
 * even when the introducer, payload and terminator straddle different PTY reads. */
export class TerminalFilter {
 private decoder=new StringDecoder('utf8');
 private state:'text'|'esc'|'string'|'end'='text';
 push(bytes:Buffer){
  let out='';
  for(const c of this.decoder.write(bytes)){
   if(this.state==='string'||this.state==='end'){
    if(c==='\x07'||c==='\x9c'||c==='\x18'||c==='\x1a'||(this.state==='end'&&c==='\\'))this.state='text';
    else this.state=c==='\x1b'?'end':'string';
   }else if(c==='\x1b')this.state='esc';
   else if((this.state==='esc'&&']PX^_'.includes(c))||'\x90\x98\x9d\x9e\x9f'.includes(c))this.state='string';
   else{
    if(this.state==='esc')out+='\x1b';
    this.state='text';
    if(!/[\x00\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(c))out+=c;
   }
  }
  return Buffer.from(out);
 }
}

/** One bounded pipe in front of the PTY. Nothing is silently clipped. */
export class KeyBuffer {
 private bytes:Buffer=Buffer.alloc(0);
 get length(){return this.bytes.length}
 push(b:Buffer){
  if(this.length+b.length>65536)throw RangeError('终端输入缓冲已满');
  this.bytes=Buffer.concat([this.bytes,b])
 }
 take(available:number){
  const n=Math.min(this.length,Math.max(0,available),16384);
  const data=this.bytes.subarray(0,n);
  this.bytes=this.bytes.subarray(n);
  return data.toString('base64')
 }
}
