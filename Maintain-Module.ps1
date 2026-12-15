[CmdletBinding()]
param(
    [ValidateSet('Inspect','Check','Plan','Update','Rollback','Recover')]
    [string]$Action = 'Inspect',
    [ValidateSet('panel','client')]
    [string]$Module,
    [string]$From,
    [string]$Backup
)
$ErrorActionPreference = 'Stop'
$manager = Join-Path $PSScriptRoot 'module-manager.mjs'
$node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$node) { $node = Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1 }
$arguments = @($manager, $Action.ToLowerInvariant())
if ($Module) { $arguments += @('--module', $Module.ToLowerInvariant()) }
if ($From) {
    $candidate = Get-Item -LiteralPath $From -Force
    if (!$candidate.PSIsContainer) { throw '请用 -From 指定候选版本的解压根目录。' }
    $arguments += @('--from', $candidate.FullName)
}
if ($Backup) { $arguments += @('--backup', $Backup) }
if ($Action -ne 'Inspect') {
    $homePath = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path ([Environment]::GetFolderPath('UserProfile')) '.codex' }
    $arguments += @('--home', $homePath)
}
$data = & $node.Source @arguments
if ($LASTEXITCODE -ne 0) { throw '模块维护未完成，请核对上面的校验或恢复提示。' }
($data | Out-String | ConvertFrom-Json -AsHashtable)
