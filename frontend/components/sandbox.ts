import {action} from './protocol.js'
import {btn,e,pairs} from './view.js'
type Dialog=(title:string,html:string,caption?:string,submit?:(fields:Record<string,string>)=>Promise<void>)=>void
const tiers=[[2,'轻量 · 2 GiB · 128 个进程或线程 · 512 个文件描述符'],
  [4,'开发 · 4 GiB · 512 个进程或线程 · 4096 个文件描述符'],
  [8,'构建 · 8 GiB · 512 个进程或线程 · 4096 个文件描述符']] as const
export async function sandboxDialog(dialog:Dialog,refresh:()=>void){
 const saved=await action('local_sandbox',{op:'get'})
 const version=saved.version
 if(typeof version!=='number'||!Number.isSafeInteger(version)||version<0||!tiers.some(([n])=>n===saved.memory_gib)||typeof saved.loopback!=='boolean')
   throw Error('未确认沙箱设置，请重新打开工作台')
 dialog('沙箱资源与测试',`<p>设置适用于下一次启动或重载的沙箱。运行中的任务保留原设置。</p>
   <label>每个沙箱的内存上限<select name="memory_gib">${tiers.map(([n,text])=>
     '<option value="'+n+'"'+(n===saved.memory_gib?' selected':'')+'>'+e(text)+'</option>').join('')}</select></label>
   <small>按需占用，多个沙箱会累加。/work 和 /tmp 使用内存临时盘，分别最多占上限的 1/4 和 1/8。WSL 本身的内存上限仍生效。</small>
   <label class="ack"><input type="checkbox" name="loopback" value="yes" ${saved.loopback?'checked':''}>允许在各自的沙箱内运行回环测试</label>
   <p>仅已授权的命令可在同一沙箱内测试 TCP 服务。可用 127.0.0.1、端口 1040 至 65535 或由系统分配。仍无法访问外网、宿主服务、终端通道和其他任务。需要 Landlock ABI 4 及以上。</p>
   <small>确认前请核对本机可用内存。设置不改变文件、命令或公开检索权限。</small>`,
   '保存到本机',async fields=>{
    const memory_gib=Number(fields.memory_gib),loopback=fields.loopback==='yes'
    const result=await action('local_sandbox',{op:'save',operation_id:crypto.randomUUID(),confirmed:true,
      expected_version:version,memory_gib,loopback})
    if(result.version!==version+1||memory_gib!==result.memory_gib||loopback!==result.loopback)
      throw Error('保存回执不匹配，请重新查看沙箱设置')
    refresh()
    dialog('已保存沙箱设置',pairs([['每个沙箱',memory_gib+' GiB'],['进程与线程上限',result.tasks_max],
      ['文件描述符上限',result.nofile],['私有回环',loopback?'已开启':'关闭']])+
      '<p>下次启动或重载沙箱时生效。可以先检查本机环境。</p>'+btn('environment','检查本机环境'))
   })
}
