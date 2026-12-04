# Runs one Windows desktop viewer benchmark trial using WinBench.cs (external Win32 screen capture,
# slice marker decoding, Job Object CPU/memory tracking, and SendInput wheel/drag injection).
# PowerShell 5.1 and 7 compatible, ASCII only.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$SpecFile
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ResolvedSpec = (Resolve-Path -LiteralPath $SpecFile).ProviderPath
$Spec = ConvertFrom-Json ([IO.File]::ReadAllText($ResolvedSpec))
$Source = Join-Path $PSScriptRoot 'WinBench.cs'
if (!('Veacom.WinBench' -as [type])) {
    Add-Type -Path $Source
}

$Json = [Veacom.WinBench]::RunTrial(
    [string]$Spec.executable,
    [string]$Spec.arguments,
    [string]$Spec.workingDir,
    [string]$Spec.envKeys,
    [string]$Spec.envVals,
    [int]$Spec.totalSlices,
    [string]$Spec.rates,
    [bool]$Spec.runPaging,
    [bool]$Spec.runWl,
    [string]$Spec.openShot,
    [string]$Spec.wlShot,
    [string]$Spec.errorShot,
    [int]$Spec.openLimitMs
)

$OutDir = Split-Path -Parent ([string]$Spec.outJson)
if ($OutDir) { [IO.Directory]::CreateDirectory($OutDir) | Out-Null }
[IO.File]::WriteAllText([string]$Spec.outJson, $Json, (New-Object Text.UTF8Encoding $false))
