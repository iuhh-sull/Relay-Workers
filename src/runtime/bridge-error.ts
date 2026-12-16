import {WorkerError} from '../core/errors.js';
export const bridgeErrors:Record<string,string>={
 sandbox_oom:'沙箱内存不足（OOM）。请在工作台设置中调高沙箱内存或减少并行任务，先核对已保存的副本再恢复',
 outside_work_dir:'请使用副本内的相对路径',path_dot_prefix_forbidden:'隐藏路径不在本次副本范围',
 file_too_large_32mb:'单文件超过 32 MiB',not_utf8_text:'文件不是 UTF-8 文本',
 missing_write_permission:'本次副本没有写入授权',not_found:'副本中没有该文件或组件',invalid_arguments:'工具参数不符合声明',
 storage_full:'隔离存储已满',permission_denied:'隔离范围不允许该操作',offline:'执行器未连接',
 journal_full:'执行日志空间不足，未开始新操作',bridge_error:'隔离操作失败，请检查回执',policy_denied:'命令未获得执行批准',
 invalid_poll:'终端状态已发生变化，请核对回执',rpc_timeout:'隔离请求超时，请核对原操作回执',
 tool_disabled:'本次工具已关闭',invalid_argv_32k:'命令参数总长超过 32 KiB',
 approval_pending:'前一个请求正在审批，本次没有执行'
};
export class BridgeError extends WorkerError{
 constructor(readonly code:string,readonly transient=false){
  super((bridgeErrors[code]??(transient?'桥接响应超时，正在核对原请求':'隔离操作失败'))+' · '+code)
 }
}
