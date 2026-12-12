[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$dir = $PSScriptRoot
$script = Join-Path $dir 'Pull-Adapter.ps1'
$name = 'Clungus Adapter Pickup'
$exe = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$argsForTask = "-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File `"$script`""
$existing = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
if ($existing -and ($existing.Actions.Execute -ine $exe -or $existing.Actions.Arguments -cne $argsForTask)) {
    throw 'A different task already uses the requested name'
}
& wsl.exe -d Ubuntu --cd $dir -u root -e install -D -o root -g root -m 0755 publish_adapter.py /usr/local/libexec/clungus-publish-adapter.py
if ($LASTEXITCODE) { throw 'Could not install the Ubuntu publisher' }
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$action = New-ScheduledTaskAction -Execute $exe -Argument $argsForTask
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 2)
$settings = New-ScheduledTaskSettingsSet -Hidden -StartWhenAvailable -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 12)
Register-ScheduledTask -TaskName $name -Principal $principal -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
