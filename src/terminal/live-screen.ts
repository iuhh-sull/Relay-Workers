import headless from '@xterm/headless';
import {SerializeAddon} from '@xterm/addon-serialize';
import {ScreenBuffer} from './index.js';

type Grid={rows:number,cols:number};

// The PTY has one terminal even with no viewers or many tabs. Parse only
// filtered, live bytes here. Reconnecting browsers never answer old queries.
export class LiveScreen extends ScreenBuffer {
 private readonly terminal=new headless.Terminal({allowProposedApi:true,scrollback:500,cols:102,rows:34});
 private readonly serializer=new SerializeAddon();
 private reports='';
 private cached?:{data:string,rows:number,cols:number};
 constructor(){
  super();
  // The addon types target the DOM terminal. ANSI serialization uses the
  // shared xterm buffer API, without a canvas, document or HTML export.
  this.terminal.loadAddon(this.serializer as unknown as import('@xterm/headless').ITerminalAddon);
  this.terminal.onData(data=>{
   // Only the terminal emulator can supply a device status response. Keep
   // it separate from operator keystrokes, lease state and the message FIFO.
   if(/^\x1b\[\??\d{1,4};\d{1,4}R$/.test(data)&&this.reports.length<256)this.reports+=data;
  });
 }
 async present(chunk:Buffer,grid:Grid,replay=false){
  const term=this.terminal;
  if(replay){term.reset();this.clearFrames()}
  if(term.cols!==grid.cols||term.rows!==grid.rows)term.resize(grid.cols,grid.rows);
  this.reports='';
  await new Promise<void>(done=>term.write(chunk,done));
  this.cached=undefined;
  // Publish a sequence only once the emulator is at that exact sequence.
  super.write(chunk,grid);
  return replay?'':this.reports;
 }
 protected fullFrame(){
  if(this.cached)return this.cached;
  const {rows,cols}=this.terminal;
  let ansi=this.serializer.serialize({scrollback:300});
  if(Buffer.byteLength(ansi)>1500000)ansi=this.serializer.serialize({scrollback:0});
  return this.cached={data:Buffer.from(ansi).toString('base64'),rows,cols};
 }
 dispose(){this.terminal.dispose();this.clearFrames();this.cached=undefined}
}
