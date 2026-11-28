# Runs one Windows desktop viewer benchmark trial using WinBench.cs (external Win32 screen capture,
# slice marker decoding, Job Object CPU/memory tracking, and SendInput wheel/drag injection).
# PowerShell 5.1 and 7 compatible, ASCII only.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Executable,
    [string]$Arguments = '',
    [string]$WorkingDir = '',
    [string]$EnvKeys = '',
    [string]$EnvVals = '',
    [int]$TotalSlices = 300,
    [string]$Rates = '30,60,120',
    [switch]$RunPaging,
    [switch]$RunWl,
    [string]$OpenShot = '',
    [string]$WlShot = '',
    [string]$ErrorShot = '',
    [int]$OpenLimitMs = 120000,
    [Parameter(Mandatory = $true)][string]$OutJson
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$Source = Join-Path $PSScriptRoot 'WinBench.cs'
if (!('Veacom.WinBench' -as [type])) {
    Add-Type -Path $Source
}

$Json = [Veacom.WinBench]::RunTrial(
    $Executable,
    $Arguments,
    $WorkingDir,
    $EnvKeys,
    $EnvVals,
    $TotalSlices,
    $Rates,
    [bool]$RunPaging,
    [bool]$RunWl,
    $OpenShot,
    $WlShot,
    $ErrorShot,
    $OpenLimitMs
)

$OutDir = Split-Path -Parent $OutJson
if ($OutDir) { [IO.Directory]::CreateDirectory($OutDir) | Out-Null }
[IO.File]::WriteAllText($OutJson, $Json, (New-Object Text.UTF8Encoding $false))
