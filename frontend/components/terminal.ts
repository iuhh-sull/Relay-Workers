import {SearchAddon} from '@xterm/addon-search'
import type {Terminal} from '@xterm/xterm'
import type {FitAddon} from '@xterm/addon-fit'
import {post,acknowledge,credentials,type Lease} from './protocol.js'
import {t} from './i18n.js'

declare global {
  interface Window {
    Terminal?:typeof Terminal
    FitAddon?:{FitAddon:typeof FitAddon}
  }
}
export type Frame={n:number;data:string;rows?:number;cols?:number}
type Screen={live:boolean;gap?:boolean;snapshot?:boolean;items?:Frame[];n?:number}
const rootStyle=()=>typeof document!=='undefined'&&typeof getComputedStyle==='function'?getComputedStyle(document.documentElement):undefined
const cssValue=(style:CSSStyleDeclaration|undefined,name:string,fallback:string)=>style?.getPropertyValue(name).trim()||fallback
export async function consume(after:number, frames:Frame[], write:(bytes:Uint8Array,frame:Frame)=>Promise<void>, gap:()=>void) {
  for (let i=0;i<frames.length;i++) {
    const frame=frames[i]
    if (!Number.isSafeInteger(frame.n) || frame.n<=after) continue
    if (frame.n!==after+1) gap()
    // Waiting for an xterm callback on each tiny PTY read costs hundreds of
    // browser timer turns on reconnect. Keep resize and gap boundaries intact.
    let binary=atob(frame.data)
    while (i+1<frames.length && binary.length<65536) {
      const next=frames[i+1]
      if (!Number.isSafeInteger(next.n)||next.n!==frames[i].n+1||next.rows!==frame.rows||next.cols!==frame.cols) break
      binary+=atob(next.data)
      i++
    }
    const bytes=new Uint8Array(binary.length)
    for(let j=0;j<bytes.length;j++)bytes[j]=binary.charCodeAt(j)
    await write(bytes,frame)
    after=frames[i].n
  }
  return after
}
export class ConsoleView {
  readonly owner=crypto.randomUUID()
  private term?:Terminal
  private fit?:FitAddon
  private search?:SearchAddon
  private epoch=0
  private id=''
  private after=0
  private lease?:Lease
  private renewTimer?:number
  private buffer=''
  private sending=false
  private socket?:WebSocket
  private ready=false
  private keySeq=0
  private pending?:{seq:number,finish:(error?:Error)=>void}
  private missed=false
  private size=''
  private remoteGrid=false
  private observer:ResizeObserver
  private stopping=false
  constructor(private host:HTMLElement,private status:HTMLElement,private changed:()=>void,
              private warn:(msg:string)=>void) {
    this.observer=new ResizeObserver(()=>this.resize())
    this.observer.observe(host)
    window.addEventListener?.('focus',()=>this.resize(true))
    if(typeof document!=='undefined')document.addEventListener?.('visibilitychange',()=>this.resize(true))
    window.addEventListener?.('offline',()=>{
      if(this.socket){
        this.socket.close()
        if(this.lease)this.lost('本机连接已断开')
        this.status.textContent=t('画面断开 · 正在重连')
      }
    })
  }
  get supported() {return !!window.Terminal && !!window.FitAddon}
  get control() {return this.lease}
  get writable() {return !this.stopping && !!credentials(this.lease)}
  private sync() {
    if (this.term) this.term.options.disableStdin=!this.writable
    this.changed()
  }
  private resetLease() {
    window.clearTimeout(this.renewTimer)
    this.lease=undefined
    this.buffer=''
    this.size=''
    this.sync()
  }
  private lost(error:unknown) {
    this.resetLease()
    this.warn('终端已转只读，未确认的按键不会重发。'+String(error))
  }
  private async request(op:'acquire'|'renew') {
    const id=this.id, epoch=this.epoch, previous=this.lease
    const result=await post<Lease>('control',{op,id,owner:this.owner,generation:previous?.generation})
    const lease={owner:this.owner,generation:result.generation,expiresAt:result.expiresAt}
    if (!credentials(lease) || (previous && lease.generation!==previous.generation))
      throw Error('租约已过期或世代不匹配')
    if (this.epoch!==epoch || previous!==this.lease || this.stopping) {
      if (op==='acquire') await this.release(id,lease)
      return
    }
    this.lease=lease
    this.sync()
    this.resize()
    if (op==='acquire') this.term?.focus()
    this.renewTimer=window.setTimeout(()=>{
      if (!this.writable) return this.lost('控制权超时')
      void this.request('renew').catch(e=>{if (this.lease===lease) this.lost(e)})
    },Math.max(100,(lease.expiresAt-Date.now())*0.55))
  }
  async acquire() {
    if (!this.term || this.lease || this.stopping) throw Error('终端未就绪')
    await this.request('acquire')
  }
  private async release(id:string,lease:Lease) {
    await post('control',{op:'release',id,owner:lease.owner,generation:lease.generation})
  }
  async giveBack() {
    const id=this.id, lease=this.lease
    this.resetLease()
    if (lease) await this.release(id,lease)
    this.resize(true)
  }
  stop() {
    this.epoch++
    this.stopping=true
    this.pending?.finish(Error('已关闭终端视图'))
    this.socket?.close()
    this.socket=undefined
    this.ready=false
    if (this.lease) void this.giveBack().catch(()=>this.warn('归还回执缺失，请核对控制权'))
    this.search=undefined
    this.term?.dispose()
    this.term=undefined
    this.host.replaceChildren()
    this.fit=undefined
    this.id=''
    this.after=0
    this.sending=false
    this.missed=false
    this.remoteGrid=false
    this.status.textContent=''
  }
  open(id:string,fontSize:number) {
    if (id===this.id) return
    this.stop()
    this.stopping=false
    if (!window.Terminal || !window.FitAddon) {
      this.status.textContent=t('本地终端组件不可用，无法接管')
      return
    }
    this.id=id
    const term=this.term=new window.Terminal({disableStdin:true,allowProposedApi:true,fontSize,scrollback:5000,minimumContrastRatio:4.5,
      fontFamily:'Consolas, "Cascadia Mono", monospace, "Microsoft YaHei", "PingFang SC", "Noto Sans SC", "Noto Sans CJK SC"',cursorBlink:false,
      theme:this.colors()})
    this.fit=new window.FitAddon.FitAddon()
    term.loadAddon(this.fit)
    // A screen observer can replay an old cursor query during resize or
    // reconnect. Consume it on the output side. Filtering CPR-shaped input
    // instead would also discard keys such as Shift+F3 (CSI 1;2 R).
    for (const id of [{final:'n'},{prefix:'?',final:'n'}])
      term.parser?.registerCsiHandler(id,params=>params.length===1&&params[0]===6)
    // Keep the workbench palette when replaying OSC color setters. Let the
    // CLI query the current foreground, background and cursor (also in batches).
    for(const id of [10,11,12])term.parser?.registerOscHandler?.(id,data=>
      data.split(';').some(value=>value!=='?'))
    term.open(this.host)
    term.onData(data=>{
      if (this.term!==term || !this.writable) return
      // xterm emits DECSET 1004 focus reports on taking/returning control.
      // Sending them as keystrokes would mark an untouched prompt as unsent.
      if ((data==='\x1b[I'||data==='\x1b[O')&&term.modes?.sendFocusMode) return
      if (this.buffer.length+data.length>16384) return this.warn('终端输入过长，本段未发送')
      this.buffer+=data
      void this.flush(this.epoch)
    })
    this.resize()
    this.connect(this.epoch)
  }
  private colors(){
    const style=rootStyle()
    const background=cssValue(style,'--terminal-bg','#000000')
    const foreground=cssValue(style,'--terminal-fg','#eeeeee')
    return {background,foreground,cursor:foreground,cursorAccent:background,
      selectionForeground:foreground,selectionBackground:cssValue(style,'--line','#454545')}
  }
  applyTheme(){
    if(this.term)this.term.options.theme=this.colors()
  }
  find(text:string,previous=false,incremental=false) {
    if(!text){this.clearSearch();return false}
    if(!this.term)return false
    if(!this.search){
      const addon=new SearchAddon({highlightLimit:300})
      this.term.loadAddon(addon)
      this.search=addon
    }
    const options={regex:false,incremental,decorations:{
      matchBorder:'var(--muted)',matchOverviewRuler:'#888888',
      activeMatchBorder:'var(--terminal-fg)',activeMatchColorOverviewRuler:'#777777'
    }}
    return previous?this.search.findPrevious(text,options):this.search.findNext(text,options)
  }
  clearSearch(){
    if(this.search){
      this.search.clearDecorations()
      this.term?.clearSelection()
    }
  }
  focus(){this.term?.focus()}
  paste(text:string) {
    if(!this.term||!this.writable||!text||text.length>8000||/[\x00-\x08\x0b-\x1f\x7f]/.test(text))throw Error('请核对控制权及文本，粘贴不支持终端控制字符')
    if(!this.term.modes.bracketedPasteMode&&/[\r\n]/.test(text))throw Error('当前终端没有启用多行粘贴，请逐行输入')
    this.term.paste(text)
    this.term.focus()
  }
  font(size:number) {
    if (this.term) this.term.options.fontSize=size
    this.resize()
  }
  private viewport(){
    if(!this.host.clientWidth||!this.host.clientHeight||typeof document!=='undefined'&&document.hidden)return
    const grid=this.fit?.proposeDimensions()
    if(!grid||!Number.isInteger(grid.cols)||!Number.isInteger(grid.rows))return
    return {...grid,focused:typeof document!=='undefined'&&document.hasFocus()}
  }
  private resize(force=false) {
    if (!this.term || this.stopping) return
    const grid=this.viewport()
    if(!grid){
      if(this.ready&&this.socket?.readyState===1&&this.size){
        this.socket.send(JSON.stringify({op:'viewport',hidden:true}))
        this.size=''
      }
      return
    }
    // A viewer reports available space only. Always replay each frame at
    // the producer's actual size, including frames still in transit.
    if (!this.remoteGrid) this.fit?.fit()
    const auth=credentials(this.lease)
    if(this.ready&&this.socket?.readyState===1){
      const {cols,rows}=grid,size=(auth?'control:':'view:')+cols+'x'+rows
      if(force||size!==this.size){
        this.socket.send(JSON.stringify(auth?{op:'resize',...auth,cols,rows}:{op:'viewport',...grid}))
        this.size=size
      }
    }
  }
  private async flush(epoch:number) {
    if (this.sending) return
    this.sending=true
    try {
      while (this.buffer && this.writable && this.epoch===epoch) {
        // A lease can arrive before the first screen on a freshly opened tab.
        // Keep unsent keys until watch is acknowledged on this same socket.
        if(this.socket&&!this.ready)break
        const input=this.buffer, auth=credentials(this.lease)
        if (!auth) break
        this.buffer=''
        if(this.socket){
          if(this.socket.readyState!==1)throw Error('终端连接尚未恢复')
          await this.writeKeys(this.socket,{input,...auth})
        }else await acknowledge('keys',{id:this.id,input,...auth})
      }
    } catch (e) {
      if (epoch===this.epoch) this.lost(e)
    } finally {
      if (epoch===this.epoch) this.sending=false
    }
  }
  private writeKeys(ws:WebSocket,data:object){
    return new Promise<void>((resolve,reject)=>{
      const seq=++this.keySeq
      const timer=window.setTimeout(()=>{
        if(this.socket===ws)ws.close()
        finish(Error('未收到终端按键回执'))
      },8000)
      const finish=(error?:Error)=>{
        window.clearTimeout(timer)
        if(this.pending?.seq===seq)this.pending=undefined
        if(error)reject(error)
        else resolve()
      }
      this.pending={seq,finish}
      try{ws.send(JSON.stringify({op:'keys',seq,...data}))}catch{finish(Error('按键未获确认'))}
    })
  }
  private connect(epoch:number,failures=0){
    if(!this.term||this.epoch!==epoch)return
    if(!window.WebSocket||window.location.hostname!=='127.0.0.1'||failures>=2)return void this.poll(epoch)
    const url=new URL('./terminal/'+encodeURIComponent(this.id),location.href)
    url.protocol='ws:'
    const ws=this.socket=new WebSocket(url)
    const same=()=>this.epoch===epoch&&this.socket===ws
    const timer=window.setTimeout(()=>ws.close(),5000)
    this.keySeq=0
    this.ready=false
    this.size=''
    ws.onopen=()=>{
      if(!same())return ws.close()
      ws.send(JSON.stringify({op:'watch',after:this.after}))
    }
    ws.onmessage=async ev=>{
      if(!same())return
      try{
        const data=JSON.parse(ev.data)
        if(data.op==='error')throw Error(data.error)
        if(data.op==='ack'&&this.pending?.seq===data.seq){this.pending!.finish();return}
        if(data.op!=='screen'||!data.live||!Number.isSafeInteger(data.n))throw Error('终端返回异常')
        if(!this.ready){
          window.clearTimeout(timer)
          this.ready=true
          this.resize()
          void this.flush(epoch)
        }
        await this.draw(epoch,data,ws)
        if(same()&&ws.readyState===1)ws.send(JSON.stringify({op:'seen',n:data.n}))
      }catch(error){
        if(same()){
          if(this.lease)this.lost(error)
          ws.close()
        }
      }
    }
    ws.onerror=()=>ws.close()
    ws.onclose=()=>{
      window.clearTimeout(timer)
      if(!same())return
      const connected=this.ready
      this.socket=undefined
      this.ready=false
      this.pending?.finish(Error('未收到终端按键回执'))
      this.size=''
      if(this.lease)this.lost('连接已断开')
      this.status.textContent=t('画面断开 · 正在重连')
      window.setTimeout(()=>this.connect(epoch,connected?0:failures+1),connected?600:1200)
    }
  }
  private async draw(epoch:number,screen:Screen,ws?:WebSocket){
    const term=this.term
    if(!term)return
    const active=()=>epoch===this.epoch&&(!ws||ws===this.socket)
    let after=this.after
    if(screen.gap || (screen.n!==undefined&&screen.n<this.after)){
      // A serialized grid replaces our old cursor, attributes and scrollback.
      // Older servers only have a truncated ring, so keep their warning.
      if(this.after)term.reset()
      const first=screen.items?.[0]?.n
      const restored=screen.snapshot===true&&first!==undefined&&Number.isSafeInteger(first)&&first>0
      after=restored?first-1:0
      this.missed=!restored
    }
    const next=await consume(after,screen.items??[],(bytes,{cols,rows})=>new Promise(resolve=>{
      if(!active())return resolve()
      if(cols!==undefined&&rows!==undefined&&Number.isSafeInteger(cols)&&Number.isSafeInteger(rows)&&
        cols>=30&&cols<=400&&rows>=10&&rows<=200){
        this.remoteGrid=true
        if(cols!==term.cols||rows!==term.rows)term.resize(cols,rows)
      }
      term.write(bytes,resolve)
    }),()=>{if(active())this.missed=true})
    if(!active())return
    this.after=next
    this.status.textContent=t((this.missed?'输出有缺帧 · ':'')+'序号 '+next+(ws?' · 实时':' · 兼容模式'))
  }
  private async poll(epoch:number) {
    const term=this.term
    if (!term || this.epoch!==epoch) return
    let delay=this.writable?250:1000
    try {
      if (this.lease && !this.writable) this.lost('控制权已到期')
      const auth=credentials(this.lease)
      const viewport=this.viewport()
      const {cols,rows}=viewport??term, size=cols+'x'+rows
      const resize=auth&&viewport&&size!==this.size?{...auth,cols,rows}:!auth&&viewport?{viewport}:undefined
      const screen=await post<Screen>('screen',{id:this.id,after:this.after,...resize})
      if (epoch!==this.epoch) return
      if (!screen.live) {
        this.status.textContent=t('终端未连接 · 保留最近画面')
        if (this.lease) this.lost('终端已断开')
        delay=1500
      } else {
        if (resize && this.writable) this.size=size
        await this.draw(epoch,screen)
      }
    } catch (e) {
      if (epoch!==this.epoch) return
      this.status.textContent=t('画面断开 · 正在重连')
      if (this.lease) this.lost(e)
      delay=2000
    }
    if (epoch===this.epoch) window.setTimeout(()=>void this.poll(epoch),delay)
  }
}
