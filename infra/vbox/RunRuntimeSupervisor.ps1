# Windows PowerShell entry point for Task Scheduler. Resolve PowerShell 7 on each
# run so an update to the packaged runtime does not invalidate the task action.
param([Parameter(Mandatory)][string]$Config)
$ErrorActionPreference='Stop'
$shell = Get-Command pwsh.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
if (!$shell) {
    $app = Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*' | Sort-Object Version -Descending | Select-Object -First 1
    if (!$app) { throw 'PowerShell 7 is unavailable' }
    $shell = Join-Path $app.InstallLocation 'dependencies\native\powershell\pwsh.exe'
}
& $shell -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File (Join-Path $PSScriptRoot 'RuntimeSupervisor.ps1') -Config $Config
exit $LASTEXITCODE
