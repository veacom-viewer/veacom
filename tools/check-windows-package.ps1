# Checks the Windows release package and its installer, for the hosted Windows job (.github/workflows/windows.yml).
# Run from the repository root with Windows PowerShell or pwsh after electron-builder (installed in packaging/):
#   -Action Package    the packaged engine is the one this job built, and its app-local runtime is intact
#   -Action Install    silent per-user install: files, engine and uninstall registration in place, in a folder
#                      named after the product; Explorer's "Open with VEAcom" entries run the installed program
#   -Action Uninstall  silent uninstall: folder, registration, Explorer entries and processes gone
#   -Action Running    the installer and the uninstaller over a VEAcom that runs from the install folder: in a
#                      window they ask first, Cancel leaves VEAcom running and OK ends it; a silent run ends it.
#                      A VEAcom that runs from another folder keeps running through all of it. An installer that
#                      lies in the install folder stops with exit code 2 and leaves the install as it was
#   -Action Update     the installer over the older release -Previous while that release runs: every file of
#                      the package replaces the older one
# Each action writes <action>.json into -Output and throws on any failure. Install also writes the installed
# executable to $GITHUB_OUTPUT as `executable`, when that file is set.
#
# The installer and the uninstaller find a running VEAcom by asking Windows themselves (packaging/running-app.nsh).
# Every run of them here is followed to the end of all it starts (tools/lib/setup-run.ps1), and fails when one of
# those programs is PowerShell, cmd, tasklist, taskkill or findstr.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][ValidateSet('Package', 'Install', 'Uninstall', 'Running', 'Update')][string]$Action,
    [Parameter(Mandatory=$true)][string]$Output,
    [string]$Release = 'release-electron',
    [string]$Engine = 'native\target\release\veacom-core.exe',
    [string]$Product = 'VEAcom Electron',
    [string]$Previous = '')
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Output = [IO.Path]::GetFullPath($Output)
[IO.Directory]::CreateDirectory($Output) | Out-Null
$Package = [IO.Path]::GetFullPath((Join-Path $Release 'win-unpacked'))

function Save-Json([string]$Name, $Value) {
    [IO.File]::WriteAllText((Join-Path $Output $Name), ($Value | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding $false))
}
function Get-Sha256([string]$Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Get-Field($Object, [string]$Name) { if ($Object.PSObject.Properties[$Name]) { $Object.$Name } else { $null } }
function Get-Registration {
    @(Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue |
        Where-Object { [string](Get-Field $_ 'DisplayName') -like "$Product*" })
}
function Get-InstallFolder {
    $Registered = @(Get-Registration | ForEach-Object { Get-Field $_ 'InstallLocation' } | Where-Object { $_ })
    if ($Registered.Count) { return ([string]$Registered[0]).Trim('"').TrimEnd('\') }
    return (Join-Path $env:LOCALAPPDATA "Programs\$Product")
}
function Wait-Until([scriptblock]$Condition, [int]$Seconds) {
    $Until = [DateTime]::UtcNow.AddSeconds($Seconds)
    while (!(& $Condition)) {
        if ([DateTime]::UtcNow -ge $Until) { return $false }
        Start-Sleep -Seconds 2
    }
    return $true
}
# Explorer's entries (packaging/explorer-entries.nsh) under the current user's classes. A key can hold `*`, so every
# path is taken literally.
$Classes = 'Registry::HKEY_CURRENT_USER\Software\Classes'
$ExplorerVerbs = @('Directory', 'Drive', 'SystemFileAssociations\.zip', 'SystemFileAssociations\.rar', '*')
function Get-ClassValue([string]$Key, [string]$Name = '') {
    $Item = Get-Item -LiteralPath "$Classes\$Key" -ErrorAction SilentlyContinue
    if ($Item) { return $Item.GetValue($Name) }
    return $null
}
function Test-ListedForDcm {
    $Listed = Get-Item -LiteralPath "$Classes\.dcm\OpenWithProgids" -ErrorAction SilentlyContinue
    return [bool]($Listed -and ($Listed.GetValueNames() -contains 'VEAcom.dcm'))
}
function Get-ExplorerEntriesLeft {
    $Left = @(@($ExplorerVerbs | ForEach-Object { "$_\shell\VEAcom" }) + 'VEAcom.dcm' | Where-Object { Test-Path -LiteralPath "$Classes\$_" })
    if (Test-ListedForDcm) { $Left += '.dcm\OpenWithProgids' }
    return $Left
}

. (Join-Path $PSScriptRoot 'lib\setup-run.ps1')
# What neither the installer nor the uninstaller may start. An installer over an older release runs that release's
# own uninstaller, as old-uninstaller.exe, and a release from before the check in packaging/running-app.nsh starts
# PowerShell there. It turns to cmd and the others only on a PC without PowerShell, which the hosted runner is not.
$Unwanted = @('powershell.exe', 'cmd.exe', 'tasklist.exe', 'taskkill.exe', 'findstr.exe')
# Every run below, for the action's result file. It is written with ToArray(): Windows PowerShell's @() throws on a
# List[object].
$SetupRuns = New-Object System.Collections.Generic.List[object]
# Runs the installer or the uninstaller to the end of everything it starts, and returns what it started and showed.
# -Answers gives the button for each message it is expected to show, and -Wizard steps through its pages
# (tools/lib/setup-run.ps1). Throws when the record is not complete, when one of $Unwanted is in it (with
# -OlderUninstaller, PowerShell may run under the older release's uninstaller), when it showed another number of
# messages than -Answers has, or when its exit code is not -ExitCode.
function Invoke-Recorded([string]$What, [string]$Program, [string]$Arguments, [int]$ExitCode = 0, [int[]]$Answers = $null, [switch]$Wizard, [switch]$OlderUninstaller) {
    $Run = Invoke-Setup -Program $Program -Arguments $Arguments -Answers $Answers -Wizard:$Wizard
    $Record = [ordered]@{ run = $What; exitCode = $Run.ExitCode
        programs = @($Run.Processes | ForEach-Object { if ($_.Path) { Split-Path -Leaf $_.Path } else { "process $($_.Id)" } })
        messages = @($Run.Messages | ForEach-Object { [ordered]@{ text = $_.Text; buttons = @($_.Buttons); answer = $_.Answer } })
        pages = @($Run.Pages) }
    $SetupRuns.Add($Record)
    $Shown = @($Run.Messages | ForEach-Object { "'$($_.Text -replace '\s+', ' ')' answered $($_.Answer)" })
    $Line = "${What}: exit code $($Run.ExitCode); programs: $($Record.programs -join ', ')"
    if ($Shown.Count) { $Line += "; showed $($Shown -join '; ')" }
    if ($Run.Pages.Count) { $Line += "; wizard buttons pressed: $($Run.Pages -join ', ')" }
    Write-Host $Line
    $Problems = @(Test-SetupRun $Run)
    if ($Problems.Count) { throw "${What}: the record of what it started is not complete: $($Problems -join '; ')." }
    $Older = @()
    if ($OlderUninstaller) {
        $Older = @($Run.Processes | Where-Object { $_.Path -and (Split-Path -Leaf $_.Path) -eq 'old-uninstaller.exe' } | ForEach-Object { $_.Id })
        $Record.underOlderUninstaller = @(Get-SetupProgram $Run $Unwanted | ForEach-Object { Split-Path -Leaf $_.Path })
    }
    # Only PowerShell may run under the older uninstaller; the other programs count wherever they run.
    $Found = @(Get-SetupProgram $Run @('powershell.exe') $Older) + @(Get-SetupProgram $Run @($Unwanted -ne 'powershell.exe'))
    $Started = @($Found | ForEach-Object { Split-Path -Leaf $_.Path })
    if ($Started.Count) { throw "$What started $($Started -join ', ')." }
    $Expected = 0
    if ($Answers) { $Expected = $Answers.Count }
    if ($Run.Messages.Count -ne $Expected) { throw "$What showed $($Run.Messages.Count) messages, not ${Expected}: $($Shown -join '; ')" }
    if ($Run.ExitCode -ne $ExitCode) { throw "$What exited with $($Run.ExitCode), not $ExitCode." }
    return $Record
}
# The one question the installer and the uninstaller ask while VEAcom runs: electron-builder's "is running" text,
# in the hosted runner's English, with OK and Cancel.
function Assert-Asked($Record) {
    $Question = $Record.messages[0]
    if ($Question.text -notlike "$Product is running.*" -or ($Question.buttons -join ' ') -ne '1 2') {
        throw "$($Record.run) did not ask '$Product is running' with OK and Cancel, but '$($Question.text)' with the buttons $($Question.buttons -join ' ')."
    }
}
function Get-Installer {
    $Installers = @(Get-ChildItem -LiteralPath $Release -Filter '*-Installer.exe' -File)
    if ($Installers.Count -ne 1) { throw "Expected one installer in $Release, found $($Installers.Count)." }
    return $Installers[0]
}
function Assert-NotInstalled {
    if (@(Get-Registration).Count -or (Test-Path -LiteralPath (Get-InstallFolder))) { throw "$Product is already installed; this check needs a clean machine." }
}
# The processes that run a program from a folder or below it.
function Get-ProcessIn([string]$Folder) {
    @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
        $Path = Get-Field $_ 'Path'
        $Path -and $Path.StartsWith($Folder + '\', [StringComparison]::OrdinalIgnoreCase) })
}
# Each VEAcom this check starts gets a data folder of its own, so that two can run side by side.
$Data = Join-Path ([IO.Path]::GetTempPath()) "veacom-package-check-$PID"
# Starts a VEAcom and returns its process once its helper processes run as well.
function Start-Veacom([string]$Executable) {
    $env:VEACOM_USER_DATA = Join-Path $Data ([Guid]::NewGuid().ToString('N'))
    try { $Started = Start-Process -FilePath $Executable -PassThru } finally { Remove-Item Env:\VEACOM_USER_DATA }
    $From = Split-Path -Parent $Executable
    $Up = Wait-Until { $Started.HasExited -or @(Get-ProcessIn $From).Count -ge 3 } 60
    if (!$Up -or $Started.HasExited) { throw "VEAcom did not stay running from $From." }
    return $Started
}
# The files of the package that a folder lacks or holds with other bytes.
function Get-PackageDifference([string]$Folder) {
    @(Get-ChildItem -LiteralPath $Package -Recurse -File | ForEach-Object {
        $Name = $_.FullName.Substring($Package.Length + 1)
        $Copy = Join-Path $Folder $Name
        if (!(Test-Path -LiteralPath $Copy -PathType Leaf) -or (Get-Sha256 $Copy) -ne (Get-Sha256 $_.FullName)) { $Name } })
}

$PackagedEngine = Join-Path $Package 'resources\native\veacom-core.exe'
if ($Action -eq 'Package') {
    $Native = Split-Path $PackagedEngine
    $Built = Get-Sha256 $Engine
    $Packaged = Get-Sha256 $PackagedEngine
    if ($Built -ne $Packaged) { throw "The packaged engine ($Packaged) is not the one this job built ($Built)." }
    # Windows PowerShell's ConvertFrom-Json passes a JSON array on as one object; @() of the variable unwraps it.
    $Parsed = ConvertFrom-Json ([IO.File]::ReadAllText((Join-Path $Native 'windows-runtime-manifest.json')))
    $Runtime = @($Parsed)
    if (!$Runtime.Count) { throw 'The package has no app-local Visual C++ runtime.' }
    foreach ($Library in $Runtime) {
        $File = Join-Path $Native $Library.name
        if (!(Test-Path -LiteralPath $File -PathType Leaf)) { throw "The package lacks $($Library.name) from its runtime manifest." }
        if ((Get-Sha256 $File) -ne $Library.sha256) { throw "$($Library.name) in the package differs from its runtime manifest." }
    }
    $Files = @(Get-ChildItem -LiteralPath $Package -Recurse -File)
    Save-Json 'windows-package.json' ([ordered]@{ passed = $true; package = $Package; engineSha256 = $Packaged
        executableSha256 = (Get-Sha256 (Join-Path $Package "$Product.exe")); runtime = @($Runtime | ForEach-Object { "$($_.name) $($_.version)" })
        files = $Files.Count; megabytes = [Math]::Round((($Files | Measure-Object Length -Sum).Sum) / 1MB, 1) })
    Write-Output "Packaged engine matches the build; $($Runtime.Count) runtime libraries match their manifest."
}

# Throws unless VEAcom is installed whole: its uninstall registration, Explorer's entries running the installed
# program, and every file as packaged. Returns what it found.
function Confirm-Install {
    $Installed = $false
    if (Wait-Until { @(Get-Registration).Count -and (Test-Path -LiteralPath (Join-Path (Get-InstallFolder) "$Product.exe")) } 120) { $Installed = $true }
    if (!$Installed) { throw "The install did not leave $Product.exe and its uninstall registration within two minutes." }
    $Folder = Get-InstallFolder
    # Installed releases update in place only while the folder keeps the product's name.
    if ((Split-Path -Leaf $Folder) -cne $Product) { throw "The installer chose $Folder, not a folder named $Product." }
    $Executable = Join-Path $Folder "$Product.exe"
    $Engine = Get-Sha256 (Join-Path $Folder 'resources\native\veacom-core.exe')
    if ($Engine -ne (Get-Sha256 $PackagedEngine)) { throw 'The installed engine differs from the packaged one.' }
    $Registration = (Get-Registration)[0]
    # Explorer's entries run the installed program with --study and the path (a drive's with a dot after it, since
    # its path ends in a backslash). A .dcm file lists VEAcom under "Open with" and keeps its default program.
    $Open = "`"$Executable`" --study `"%1`""
    $Commands = [ordered]@{ 'Directory\shell\VEAcom\command' = $Open; 'Drive\shell\VEAcom\command' = "`"$Executable`" --study `"%1.`""
        'SystemFileAssociations\.zip\shell\VEAcom\command' = $Open; 'SystemFileAssociations\.rar\shell\VEAcom\command' = $Open; '*\shell\VEAcom\command' = $Open; 'VEAcom.dcm\shell\open\command' = $Open }
    foreach ($Key in $Commands.Keys) {
        $Command = Get-ClassValue $Key
        if ($Command -cne $Commands[$Key]) { throw "Explorer's entry $Key runs '$Command', not '$($Commands[$Key])'." }
    }
    foreach ($Verb in $ExplorerVerbs) {
        if (!(Get-ClassValue "$Verb\shell\VEAcom")) { throw "Explorer's entry $Verb\shell\VEAcom has no words." }
    }
    if ((Get-ClassValue '*\shell\VEAcom' 'AppliesTo') -cne 'System.FileName:="DICOMDIR"') { throw "The entry for files is not limited to files named DICOMDIR." }
    if (!(Test-ListedForDcm)) { throw 'A .dcm file does not list VEAcom under "Open with".' }
    if ((Get-ClassValue '.dcm') -eq 'VEAcom.dcm') { throw 'The installer made VEAcom the default program for .dcm files.' }
    # An install over a VEAcom that still held one of its files would keep the older file.
    $Different = @(Get-PackageDifference $Folder)
    if ($Different.Count) { throw "$($Different.Count) installed files are missing or differ from the package: $(@($Different | Select-Object -First 5) -join ', ')." }
    return [ordered]@{ folder = $Folder; executable = $Executable; engineSha256 = $Engine
        displayName = (Get-Field $Registration 'DisplayName'); displayVersion = (Get-Field $Registration 'DisplayVersion')
        explorerEntries = @($Commands.Keys); explorerWords = (Get-ClassValue 'Directory\shell\VEAcom') }
}
# Runs the uninstaller and returns what it left behind. -Apart names a folder whose own VEAcom is another one and
# may go on running.
function Invoke-Uninstall([string]$What, [string]$Arguments, [int[]]$Answers = $null, [switch]$Wizard, [string]$Apart = '') {
    $Folder = Get-InstallFolder
    $Uninstaller = Join-Path $Folder "Uninstall $Product.exe"
    if (!(Test-Path -LiteralPath $Uninstaller -PathType Leaf)) { throw "No uninstaller at $Uninstaller." }
    $Setup = Invoke-Recorded $What $Uninstaller $Arguments -Answers $Answers -Wizard:$Wizard
    # The uninstaller has ended, and so has the copy of itself that does the work. A folder that another program
    # still holds open goes a moment later.
    $Gone = Wait-Until { !(Test-Path -LiteralPath $Folder) -and !@(Get-Registration).Count } 120
    $Left = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
        $Path = Get-Field $_ 'Path'
        if ($Apart -and $Path -and $Path.StartsWith($Apart + '\', [StringComparison]::OrdinalIgnoreCase)) { return $false }
        ($Path -and $Path.StartsWith($Folder + '\', [StringComparison]::OrdinalIgnoreCase)) -or $_.ProcessName -eq $Product -or $_.ProcessName -eq 'veacom-core' })
    $Entries = @(Get-ExplorerEntriesLeft)
    return [ordered]@{ passed = ($Gone -and !$Left.Count -and !$Entries.Count); folder = $Folder; folderRemoved = !(Test-Path -LiteralPath $Folder)
        registrationRemoved = !@(Get-Registration).Count; processesLeft = @($Left | ForEach-Object { "$($_.ProcessName) $($_.Id)" })
        explorerEntriesLeft = $Entries; setup = $Setup }
}
function Assert-Uninstalled($Result) {
    if (!$Result.passed) { throw "$($Result.setup.run) left something behind: folder removed $($Result.folderRemoved), registration removed $($Result.registrationRemoved), processes $($Result.processesLeft -join ', '), Explorer entries $($Result.explorerEntriesLeft -join ', ')." }
}
# After a run over a running VEAcom: nothing runs from the install folder, and the VEAcom from another folder
# still runs.
function Assert-Ended([string]$What, [string]$Folder, $Other) {
    $Left = @(Get-ProcessIn $Folder | ForEach-Object { "$($_.ProcessName) $($_.Id)" })
    if ($Left.Count) { throw "$What left VEAcom running from ${Folder}: $($Left -join ', ')." }
    if ($Other.HasExited) { throw "$What ended the VEAcom that runs from another folder." }
}
# Ends the VEAcoms this check started and removes their data folders, as far as Windows lets it: the check has
# its result by then.
function Stop-Started([string]$Folder) {
    foreach ($From in @($Package, $Folder)) {
        if ($From) { Get-ProcessIn $From | Stop-Process -Force -ErrorAction SilentlyContinue }
    }
    Remove-Item -LiteralPath $Data -Recurse -Force -ErrorAction SilentlyContinue
}

if ($Action -eq 'Install') {
    $Installer = Get-Installer
    Assert-NotInstalled
    $Setup = Invoke-Recorded 'The silent installer' $Installer.FullName '/S'
    $Install = Confirm-Install
    Save-Json 'install.json' ([ordered]@{ passed = $true; installer = $Installer.Name; installerBytes = $Installer.Length
        installerSha256 = (Get-Sha256 $Installer.FullName); folder = $Install.folder; engineSha256 = $Install.engineSha256
        filesAsPackaged = $true; displayName = $Install.displayName; displayVersion = $Install.displayVersion
        explorerEntries = $Install.explorerEntries; explorerWords = $Install.explorerWords; setup = $Setup })
    if ($env:GITHUB_OUTPUT) { [IO.File]::AppendAllText($env:GITHUB_OUTPUT, "executable=$($Install.executable)`n") }
    Write-Output "Installed $($Installer.Name) into $($Install.folder)."
}
elseif ($Action -eq 'Uninstall') {
    $Result = Invoke-Uninstall 'The silent uninstaller' '/S'
    Save-Json 'uninstall.json' $Result
    Assert-Uninstalled $Result
    Write-Output "Uninstalled: $($Result.folder) and its registration are gone, and nothing of it is running."
}
elseif ($Action -eq 'Running') {
    $Installer = Get-Installer
    Assert-NotInstalled
    $Folder = ''
    try {
        Invoke-Recorded 'The silent installer' $Installer.FullName '/S' | Out-Null
        $Install = Confirm-Install
        $Folder = $Install.folder
        # A VEAcom of the same name that runs from another folder, here the package this job built, is not the
        # installed one: no run below may end it.
        $Other = Start-Veacom (Join-Path $Package "$Product.exe")

        $Mine = Start-Veacom $Install.executable
        $Asked = Invoke-Recorded 'The installer, answered Cancel' $Installer.FullName '/currentuser' -ExitCode 2 -Answers @(2) -Wizard
        Assert-Asked $Asked
        if ($Mine.HasExited -or $Other.HasExited) { throw 'Cancel did not leave both VEAcoms running.' }
        $Asked = Invoke-Recorded 'The installer, answered OK' $Installer.FullName '/currentuser' -Answers @(1) -Wizard
        Assert-Asked $Asked
        Assert-Ended $Asked.run $Folder $Other
        Confirm-Install | Out-Null

        Start-Veacom $Install.executable | Out-Null
        $Silent = Invoke-Recorded 'The silent installer over a running VEAcom' $Installer.FullName '/S'
        Assert-Ended $Silent.run $Folder $Other
        Confirm-Install | Out-Null

        # An installer in the install folder, or below it, would be ended by the uninstaller it runs, with nothing left
        # installed. It stops before that: silently, silently into another folder, and in a window, where it says why.
        $Inside = Join-Path $Folder 'setup'
        New-Item -ItemType Directory -Path $Inside | Out-Null
        $Copy = Join-Path $Inside $Installer.Name
        Copy-Item -LiteralPath $Installer.FullName -Destination $Copy
        $Elsewhere = Join-Path $Data $Product
        $Stopped = @((Invoke-Recorded 'The silent installer in the install folder' $Copy '/S' -ExitCode 2),
            (Invoke-Recorded 'The silent installer in the install folder, into another' $Copy "/S /D=$Elsewhere" -ExitCode 2),
            (Invoke-Recorded 'The installer in the install folder' $Copy '/currentuser' -ExitCode 2 -Answers @(1) -Wizard))
        foreach ($Record in $Stopped) {
            if ($Record.programs.Count -ne 1) { throw "$($Record.run) started $($Record.programs -join ', '), not itself alone." }
        }
        $Reason = $Stopped[2].messages[0]
        if ($Reason.text -notlike "This installer is in the folder of the installed $Product*" -or !$Reason.text.Contains($Folder)) { throw "$($Stopped[2].run) did not say why it stopped, but '$($Reason.text)'." }
        if (Test-Path -LiteralPath (Join-Path $Elsewhere "$Product.exe")) { throw "$($Stopped[1].run) installed into $Elsewhere." }
        if ((Confirm-Install).folder -ne $Folder) { throw 'An installer that stopped changed the registered install folder.' }
        # The copy goes with the folder in the uninstall below.

        Start-Veacom $Install.executable | Out-Null
        $Removed = Invoke-Uninstall 'The uninstaller, answered OK' '/currentuser' -Answers @(1) -Wizard -Apart $Package
        Assert-Asked $Removed.setup
        Assert-Uninstalled $Removed
        Assert-Ended $Removed.setup.run $Folder $Other

        Invoke-Recorded 'The silent installer' $Installer.FullName '/S' | Out-Null
        $Install = Confirm-Install
        Start-Veacom $Install.executable | Out-Null
        $Removed = Invoke-Uninstall 'The silent uninstaller over a running VEAcom' '/S' -Apart $Package
        Assert-Uninstalled $Removed
        Assert-Ended $Removed.setup.run $Folder $Other
    }
    finally { Stop-Started $Folder }
    Save-Json 'running.json' ([ordered]@{ passed = $true; installer = $Installer.Name; setupRuns = $SetupRuns.ToArray() })
    Write-Output "The installer and the uninstaller asked before they ended a running $Product, ended it without a window when silent, and left the one from $Package running. An installer in the install folder stopped and changed nothing."
}
elseif ($Action -eq 'Update') {
    if (!$Previous -or !(Test-Path -LiteralPath $Previous -PathType Leaf)) { throw '-Action Update needs -Previous, the installer of an older release.' }
    $Previous = (Resolve-Path -LiteralPath $Previous).Path
    $Installer = Get-Installer
    Assert-NotInstalled
    $Folder = ''
    try {
        # The older release as its users have it: installed by its own installer, whose programs are recorded and not
        # judged, and running.
        $Older = Invoke-Setup -Program $Previous -Arguments '/S'
        $OlderStarted = @($Older.Processes | ForEach-Object { if ($_.Path) { Split-Path -Leaf $_.Path } else { "process $($_.Id)" } })
        Write-Host "The older installer: exit code $($Older.ExitCode); programs: $($OlderStarted -join ', ')"
        # Its programs are not judged, but its record must be as complete as the new installer's.
        $OlderProblems = @(Test-SetupRun $Older)
        if ($OlderProblems.Count) { throw "The older installer: the record of what it started is not complete: $($OlderProblems -join '; ')." }
        if ($Older.ExitCode -ne 0) { throw "The older installer exited with $($Older.ExitCode)." }
        # The older release looks for a running VEAcom through PowerShell at every install. A record that misses it
        # would not show what the new installer starts either.
        if ($OlderStarted -notcontains 'powershell.exe') { throw 'The record of the older installer does not show the PowerShell it starts.' }
        if (!(Wait-Until { @(Get-Registration).Count -and (Test-Path -LiteralPath (Join-Path (Get-InstallFolder) "$Product.exe")) } 120)) { throw 'The older release did not install.' }
        $Folder = Get-InstallFolder
        $OlderVersion = [string](Get-Field (Get-Registration)[0] 'DisplayVersion')
        $Replaced = @(Get-PackageDifference $Folder)
        if (!$Replaced.Count) { throw "The older release's files are the package's own; this check needs an older release to update from." }
        Start-Veacom (Join-Path $Folder "$Product.exe") | Out-Null
        $Setup = Invoke-Recorded 'The silent installer over the older release' $Installer.FullName '/S' -OlderUninstaller
        $Left = @(Get-ProcessIn $Folder | ForEach-Object { "$($_.ProcessName) $($_.Id)" })
        if ($Left.Count) { throw "$($Setup.run) left the older VEAcom running: $($Left -join ', ')." }
        $Install = Confirm-Install
        $Removed = Invoke-Uninstall 'The silent uninstaller' '/S'
        Assert-Uninstalled $Removed
    }
    finally { Stop-Started $Folder }
    Save-Json 'update.json' ([ordered]@{ passed = $true; olderInstaller = (Split-Path -Leaf $Previous); olderVersion = $OlderVersion
        olderInstallerStarted = $OlderStarted; olderFilesReplaced = $Replaced.Count; installer = $Installer.Name
        displayVersion = $Install.displayVersion; setupRuns = $SetupRuns.ToArray() })
    Write-Output "Updated $Product $OlderVersion while it ran: $($Replaced.Count) files replaced. Under its own uninstaller the older release started: $($Setup.underOlderUninstaller -join ', ')."
}
