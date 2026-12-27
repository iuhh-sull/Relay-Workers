# Invoked by manage.ps1. Keep the registered local marketplace in place.
# Codex replaces the versioned cache via "plugin add" for the same plugin ID.
if($Action -notin @('Upgrade','Rollback') -or !$codex){throw '请从 manage.ps1 运行 Upgrade 或 Rollback。'}
$source=Join-Path $catalog 'plugins/relay-workers'
$cacheRoot=Split-Path -Parent $cache
$newVersion='2.7.0'
$backupPattern='^version-backup-(2[.]3[.]1|2[.]4[.][012]|2[.]5[.]0|2[.]6[.]0)-\d{8}-\d{6}-\d{3}-[a-f0-9]{8}$'

# Version switching never opens a job database or follows a relocated store.
# Changes require an explicit data backup and compatibility check.
function Get-RelayDataStamp {
 if(Test-Path -LiteralPath (Join-Path $store '.relay-storage-moved')){return 'moved'}
 $parts=@('local')
 foreach($file in @('relay.sqlite','relay.sqlite-wal','relay.sqlite-journal')){
   $item=Join-Path $store $file
   if(Test-Path -LiteralPath $item){
     Test-RelayPlainPath $item
     $stat=Get-Item -LiteralPath $item -Force
     $parts+="$file/$($stat.Length)/$($stat.LastWriteTimeUtc.Ticks)"
   }
 }
 return $parts -join '|'
}

function Test-RelayPlainPath([string]$Path) {
 if((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){
   throw '版本目录或清单含链接，已停止。'
 }
}
function Get-RelayVersionDigest([string]$Root,[string]$Version){
 Test-RelayManifest $Root
 $info=Get-Content -LiteralPath (Join-Path $Root '.codex-plugin/plugin.json') -Raw -Encoding utf8 | ConvertFrom-Json
 $layout=Get-Content -LiteralPath (Join-Path $Root 'modules.json') -Raw -Encoding utf8 | ConvertFrom-Json
 if($info.name -cne 'relay-workers' -or $info.version -cne $Version -or
    $info.mcpServers -cne './.mcp.json' -or $layout.core -cne $Version -or
    (Get-FileHash -LiteralPath (Join-Path $Root '.mcp.json')).Hash -ne
    (Get-FileHash -LiteralPath (Join-Path $plugin '.mcp.json')).Hash){
   throw "插件版本或 MCP 入口与 $Version 不符。"
 }
 (Get-FileHash -LiteralPath (Join-Path $Root 'SHA256SUMS')).Hash
}
function Confirm-RelayVersion([string]$Version,[string]$Expected){
 $status=Read-RelayStatus @($Version)
 $installed=Join-Path $cacheRoot $Version
 $items=@(Get-ChildItem -LiteralPath $cacheRoot -Force)
 if(!$status -or !$status.installed -or !$status.enabled -or $items.Count -ne 1 -or
    $items[0].Name -cne $Version -or !(Test-RelayMcp $installed)){
   throw "请先确认 $Version 已启用、仅有一个缓存版本，且 MCP 从对应缓存启动。"
 }
 foreach($dir in @($source,$installed)){
   if((Get-RelayVersionDigest $dir $Version) -ne $Expected){throw "市场、缓存或备份与 $Version 清单不符。"}
 }
}
function Get-RelayPreviousRelease([string]$InstalledDigest){
 $previous=Get-ChildItem -LiteralPath $store -Directory -Filter 'version-backup-2.*' |
    Where-Object {$_.Name -cmatch $backupPattern -and (!$Name -or $_.Name -ceq $Name)} |
    Sort-Object { $_.Name.Substring(21) } -Descending
 foreach($folder in $previous){
   Test-RelayPlainPath $folder.FullName
   $previousVersion=([regex]::Match($folder.Name,$backupPattern)).Groups[1].Value
   $receipt=Join-Path $folder.FullName 'complete.json'
   if(!(Test-Path -LiteralPath $receipt -PathType Leaf)){continue}
   Test-RelayPlainPath $receipt
   $info=Get-Content -LiteralPath $receipt -Raw -Encoding utf8 | ConvertFrom-Json
   if($info.schema -ne 1 -or $info.after -cne $InstalledDigest -or !(Test-RelayPath $info.cacheRoot $cacheRoot)){continue}
   foreach($tag in @('cache','source')){
     if((Get-RelayVersionDigest (Join-Path $folder.FullName $tag) $previousVersion) -cne $info.before){
       throw '旧版备份未通过校验，保留当前安装。'
     }
   }
   $stamp=Get-RelayDataStamp
   if($stamp -eq 'moved' -or $stamp -cne $info.dataStamp){
     if(!$ConfirmDataBackup){
       throw '保存位置已迁移或任务库可能已变化。旧版不支持刷新层和写回恢复点。请先停止后台、备份并导出成果，核对 MIGRATION.md，确认可恢复兼容数据后再使用 manage.ps1 -Action Rollback -ConfirmDataBackup。'
     }
     Write-Warning '仅回退程序，启动旧版前请恢复已核对的兼容数据。不要用旧版继续新格式任务。'
   }
   return @{source=(Join-Path $folder.FullName 'source');version=$previousVersion}
 }
 throw '未找到与当前安装匹配的升级备份。请保留现有文件，核对 MIGRATION.md。'
}
function Switch-RelayVersion {
 Test-RelayOwned
 $marketplace='.agents/plugins/marketplace.json'
 foreach($p in @('plugins','.agents','.agents/plugins',$marketplace)){Test-RelayPlainPath (Join-Path $catalog $p)}
 foreach($p in @('plugins','plugins/cache','plugins/cache/relay-local-v2','plugins/cache/relay-local-v2/relay-workers')){
   Test-RelayPlainPath (Join-Path $homePath $p)
 }
 if((Get-FileHash -LiteralPath (Join-Path $catalog $marketplace)).Hash -ne
    (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot $marketplace)).Hash){
   throw '本地市场注册清单与发行包不符，已保留原安装。'
 }
 $status=Read-RelayStatus @('2.3.1','2.4.0','2.4.1','2.4.2','2.5.0','2.6.0',$newVersion)
 if(!$status -or !$status.installed){throw '请先使用 manage.ps1 -Action Install 安装插件。'}
 $version=$status.version
 $before=Get-RelayVersionDigest $source $version
 Confirm-RelayVersion $version $before
 if($Action -eq 'Rollback' -and $version -ne $newVersion){
   Write-Host "当前安装为 $version，无需回退。"
   return
 }
 if($Action -eq 'Upgrade' -and $version -eq $newVersion){
   if((Get-RelayVersionDigest $plugin $version) -ne $before){
     throw '已安装同版本的不同运行文件。如需替换请核对后使用 Update。'
   }
   Write-Host "当前已是 $version，市场、缓存和 MCP 检查通过。"
   return
 }
 foreach($file in Get-ChildItem -LiteralPath $store -Filter 'desk*.json' -File){
   if($file.Name -notmatch '^desk(?:-\d+)?[.]json$'){continue}
   Test-RelayPlainPath $file.FullName
   $desk=Get-Content -LiteralPath $file.FullName -Raw -Encoding utf8 | ConvertFrom-Json
   if($desk.pid -and (Get-Process -Id $desk.pid -ErrorAction SilentlyContinue) -and
      ((Test-RelayPath $desk.entry (Join-Path $cacheRoot "$version/server.mjs")) -or
       (Test-RelayPath $desk.entry (Join-Path $source 'server.mjs')))){
     throw '已安装版工作台仍在运行。请先保存任务并正常退出后台，再重新运行。未停止任何进程。'
   }
 }
 $candidate=$plugin
 $targetVersion=$newVersion
 if($Action -eq 'Rollback'){
   $restore=Get-RelayPreviousRelease $before
   $candidate=$restore.source
   $targetVersion=$restore.version
 }
 $after=Get-RelayVersionDigest $candidate $targetVersion
 $dataStamp=Get-RelayDataStamp
 $id="version-backup-$version-"+(Get-Date -Format 'yyyyMMdd-HHmmss-fff')+'-'+[guid]::NewGuid().ToString('N').Substring(0,8)
 $backup=Join-Path $store $id
 $prior=Join-Path $backup 'source'
 $stage=Join-Path $backup 'candidate'
 $copy=Join-Path $backup 'cache'
 $null=New-Item -ItemType Directory -Path $backup
 Copy-Item -LiteralPath (Join-Path $cacheRoot $version) -Destination $copy -Recurse -Force
 Copy-Item -LiteralPath $candidate -Destination $stage -Recurse -Force
 if((Get-RelayVersionDigest $copy $version) -cne $before -or
    (Get-RelayVersionDigest $stage $targetVersion) -cne $after){throw '备份或候选副本校验失败，原安装未改动。'}
 Backup-RelayConfig
 Write-Host "版本备份 $id"
 [IO.Directory]::Move($source,$prior)
 $activated=$false
 try{
   if((Get-RelayVersionDigest $prior $version) -cne $before){throw '切换过程中原市场发生变化。'}
   [IO.Directory]::Move($stage,$source)
   $activated=$true
   Invoke-RelayPlugin @('add',$slot,'--json')
   Confirm-RelayVersion $targetVersion $after
   $record=@{schema=1;before=$before;after=$after;cacheRoot=$cacheRoot;dataStamp=$dataStamp}
   $record | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $backup 'complete.json') -Encoding utf8
 }catch{
   $problem=$_.Exception.Message
   try{
     if($activated){[IO.Directory]::Move($source,$stage)}
     [IO.Directory]::Move($prior,$source)
     try{Confirm-RelayVersion $version $before}
     catch{
       Invoke-RelayPlugin @('add',$slot,'--json')
       Confirm-RelayVersion $version $before
     }
   }catch{throw "版本切换失败，未能核实恢复状态。请保留备份 $id 并核对 MIGRATION.md。$problem"}
   throw "版本切换失败，已恢复并校验 $version。$problem"
 }
 Write-Host "Relay Workers $version → $targetVersion 完成。市场、缓存和 MCP 检查通过。请重新打开 Codex。"
 $agPlugin=Join-Path ([Environment]::GetFolderPath('UserProfile')) '.gemini\config\plugins\relay-workers'
 if($Action -eq 'Upgrade' -and !$SyncAntigravity -and (Test-Path -LiteralPath $agPlugin -PathType Container)){
   Write-Host '提示：检测到本机同时接入了 Antigravity 插件，可运行 manage.ps1 -Action Check -SyncAntigravity 同步最新 SKILL.md 与参考文档（不会覆盖 mcp_config.json）。'
 }elseif($Action -eq 'Rollback' -and (Test-Path -LiteralPath $agPlugin -PathType Container)){
   Write-Host "提示：已回退 Codex 至 $targetVersion。如同时使用 Antigravity，请按需从目标版本目录核对技能文件。"
 }
}

$lockFile=Join-Path $store 'version-switch.lock'
if(Test-Path -LiteralPath $lockFile){Test-RelayPlainPath $lockFile}
try{$lock=[IO.File]::Open($lockFile,'OpenOrCreate','ReadWrite','None')}
catch{throw '无法取得版本切换锁。请确认没有其他升级或回退操作。'}
try{Switch-RelayVersion}finally{$lock.Dispose()}
