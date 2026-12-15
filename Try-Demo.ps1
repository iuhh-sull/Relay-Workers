[CmdletBinding()]
param([switch]$UrlOnly)
$ErrorActionPreference='Stop'
& (Join-Path $PSScriptRoot 'Open-Workbench.ps1') -Demo -UrlOnly:$UrlOnly
