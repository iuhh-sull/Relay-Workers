import type {Detail} from './protocol.js'

// A pending task still needs its materials and launch controls. Only attach
// automatically when the workbench reports a live, official CLI session.
export function nativeConsole(d:Detail) {
  return d.live && d.backend==='codex' && !d.legacy && !d.demo &&
    !['awaiting_confirmation','queued','sleeping','hibernating','completed','closed','failed','cancelled'].includes(d.status)
}

export function consoleLayout(){
  const choices=new Map<string,'terminal'|'chat'>()
  const key=(id:string)=>'relay.ui.surface.'+id
  function choose(d:Detail,next:string){
    if(!nativeConsole(d)||next!=='terminal'&&next!=='chat')return
    choices.set(d.job_id,next)
    try{sessionStorage.setItem(key(d.job_id),next)}catch{/* The in-memory choice still works. */}
  }
  function initial(d:Detail,supported:boolean) {
    if(!supported||!nativeConsole(d))return 'chat'
    let saved:string|null|undefined=choices.get(d.job_id)
    if(!saved)try{saved=sessionStorage.getItem(key(d.job_id))}catch{/* Private browsing. */}
    return saved==='chat'?'chat':'terminal'
  }
  return {choose,initial}
}
