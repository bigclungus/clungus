#requires -Version 7.3
[CmdletBinding()]
param([string]$Config='.clungus/vbox-deploy.json',[switch]$Install,[switch]$Canary)
$ErrorActionPreference = 'Stop'
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$profileFile = [IO.Path]::GetFullPath($Config,$repo)
$cfg = Get-Content -Raw -LiteralPath $profileFile | ConvertFrom-Json
$stateDir = [IO.Path]::GetFullPath($cfg.stateDir,$repo)
$local = Join-Path $stateDir 'runtime-supervisor'
$null = [IO.Directory]::CreateDirectory($local)
if ($Install) {
    $name = 'Clungus runtime supervisor ' + (Get-FileHash -LiteralPath (Join-Path $stateDir 'operator-ed25519.pub')).Hash.Substring(0,10)
    $action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -Argument (
        '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "{0}" -Config "{1}"' -f (Join-Path $PSScriptRoot 'RunRuntimeSupervisor.ps1'),$profileFile)
    $trigger = New-ScheduledTaskTrigger -Once -At ([datetime]::Now.AddMinutes(1)) -RepetitionInterval ([timespan]::FromMinutes(1))
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([timespan]::FromMinutes(15)) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
    Write-Output "Registered $name."
    return
}
# The operator deployer uses the same lock. Each tick owns at most one transition.
try { $lock = [IO.File]::Open((Join-Path $stateDir 'deploy.lock'),'Open','Read','None') }
catch [IO.IOException] { if ($Canary) { throw }; return }
try {
    $vm = (Get-Content -Raw -LiteralPath (Join-Path $stateDir 'deployment.json') | ConvertFrom-Json).active
    $base = ($vm.signature -split '/')[2]
    if ($base -cnotmatch '^[a-f0-9]{64}$' -or $vm.bootstrapId -cnotmatch '^[a-f0-9]{32}$') { throw 'Invalid deployment identity' }
    $known = (Join-Path $stateDir "$($vm.name).hosts").Replace('\','/')
    $sshOpts = @('-i',(Join-Path $stateDir 'operator-ed25519'),'-o','IdentitiesOnly=yes','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',
        '-o',"UserKnownHostsFile=`"$known`"",'-o','ConnectTimeout=5','-o','ServerAliveInterval=10','-o','ServerAliveCountMax=3')
    $guest = 'core@127.0.0.1'
    function Remote([string]$Command) {
        $output = & ssh @sshOpts -p $cfg.sshPort $guest $Command
        if ($LASTEXITCODE) { throw "Guest operation failed (exit $LASTEXITCODE)." }
        $output
    }
    function Tool([string]$Arguments) {
        (Remote "sudo /opt/clungus/tools/clungus-promote $Arguments" | Select-Object -Last 1) | ConvertFrom-Json
    }
    function Probe([string]$Revision) {
        if ($Revision -ne '--dependencies' -and $Revision -cnotmatch '^[a-f0-9]{40}$') { throw 'Invalid canary revision' }
        Remote ("sudo systemd-run --quiet --collect --pipe --wait -p User=clungus -p WorkingDirectory=/opt/clungus/current " +
            "-p EnvironmentFile=/etc/clungus/worker.env -p EnvironmentFile=/etc/clungus/local.env " +
            "/opt/clungus/current/bin/node /opt/clungus/current/infra/runtime/canary.mjs $Revision")
    }
    $file = Join-Path $local 'state.json'
    $record = if (Test-Path -LiteralPath $file) { Get-Content -Raw -LiteralPath $file | ConvertFrom-Json -AsHashtable } else { @{} }
    function Save {
        [IO.File]::WriteAllText("$file.new",($record | ConvertTo-Json -Depth 5))
        [IO.File]::Move("$file.new",$file,$true)
    }
    function Receipt([string]$Outcome) {
        if ($record.request -cnotmatch '^[a-f0-9]{32}$' -or $record.revision -cnotmatch '^[a-f0-9]{40}$' -or
            $Outcome -notin @('accepted','rejected','rolled-back')) { throw 'Invalid receipt' }
        $record.outcome = $Outcome
        $record.receiptPending = $true
        Save
        $line = "$($record.request) $($record.revision) $Outcome"
        if ($record.stage -in @('base','backup','activation','canary','confirmation','health') -and $Outcome -ne 'accepted') {
            $line += " $($record.stage)"
        }
        $dir = '/var/lib/clungus/operator-runtime-status'
        Remote "printf '%s\n' '$line' | sudo tee $dir/result.new >/dev/null && sudo chmod 0644 $dir/result.new && sudo mv -fT $dir/result.new $dir/result"
        $record.receiptPending = $false
        Save
    }
    if ((Remote 'cat /etc/clungus-bootstrap-id') -cne $vm.bootstrapId) { throw 'Unexpected guest identity' }
    $status = Tool 'status'
    if ($status.base -cne $base) { throw 'Operator base has changed. Reconcile the deployment first.' }
    if ($record.receiptPending) { Receipt $record.outcome }
    if ($status.restoring) { $status = Tool "reconcile $base" }
    if ($status.pending) {
        # Previous host process stopped before accepting its canary result.
        $status = Tool "rollback $($status.pending)"
        if ($record.request) { Receipt 'rolled-back' }
    }
    if ($Canary) {
        $rev = if ($status.active) { $status.active } else { Remote 'cat /opt/clungus/current/REVISION' }
        Probe $rev
        return
    }
    if ($record.outcome -eq 'checking') {
        # confirm may have finished immediately before the host process stopped.
        if ($status.active -ceq $record.revision) { Receipt 'accepted' } else { Receipt 'rejected' }
    }
    if ($status.active -and [datetime]::UtcNow.Ticks -ge [long]$record.nextCheck) {
        # A shared Temporal/database outage gives no evidence about the candidate.
        Probe '--dependencies'
        try { Probe $status.active; $record.failures=0 }
        catch {
            $record.failures = 1+[int]$record.failures
            Save
            if ($record.failures -lt 2) { throw }
            $bad = $status.active
            $status = Tool "rollback $bad"
            $record.stage='health'
            if ($record.revision -ceq $bad) { Receipt 'rolled-back' }
            $record.failures=0
        }
        $record.nextCheck=[datetime]::UtcNow.AddMinutes(5).Ticks
        Save
    }
    $inbox = '/var/lib/clungus/runtime-inbox'
    $request = Remote "sudo -u clungus sh -c 'if test -f $inbox/request; then timeout 3 head -c 256 $inbox/request; fi'"
    if (!$request) { return }
    if ($request -isnot [string] -or $request -cnotmatch '^([a-f0-9]{40}) ([a-f0-9]{64}) ([a-f0-9]{64}) ([a-f0-9]{32})$') { throw 'Malformed runtime request' }
    $rev,$sha,$parent,$id = $Matches[1],$Matches[2],$Matches[3],$Matches[4]
    if ($record.request -ceq $id) { return }
    $record.revision=$rev; $record.request=$id; $record.outcome='checking'; $record.stage='base'
    Save
    try {
        if ($base -cne $parent) { throw 'Rebuild against the current operator release' }
        $record.stage='backup'
        $stage='/var/lib/clungus/operator-candidates/candidate.tar'
        # Only the service account reads its own export. Bound the copy and verify
        # its digest before accepting any bytes into the operator's archive.
        Remote "umask 077 && timeout 90 sudo -u clungus head -c 1073741825 -- $inbox/$sha.tar > $stage.new && test `$(stat -c %s $stage.new) -le 1073741824 && echo '$sha  $stage.new' | sha256sum -c --status && mv -fT $stage.new $stage"
        $backup = Join-Path $local "$rev.$sha.tar"
        & scp @sshOpts -P $cfg.sshPort "${guest}:$stage" "$backup.new"
        if ($LASTEXITCODE -or (Get-FileHash -LiteralPath "$backup.new").Hash -ne $sha) { throw 'Candidate backup verification failed' }
        [IO.File]::Move("$backup.new",$backup,$true)
        $record.stage='activation'
        $trial = Tool "activate $rev $sha $base"
        $record.stage='canary'
        Probe $rev
        $record.stage='confirmation'
        $status = Tool "confirm $rev"
    } catch {
        $reason=$_
        $now = Tool 'status'
        if ($now.pending -ceq $rev) { $null = Tool "rollback $rev"; Receipt 'rolled-back' }
        else { Receipt 'rejected' }
        $remaining = Tool 'status'
        if ($backup -and $rev -notin @($remaining.active,$remaining.previous)) {
            foreach ($path in @($backup,"$backup.new")) {
                if (Test-Path -LiteralPath $path -PathType Leaf) { Remove-Item -LiteralPath $path }
            }
        }
        throw $reason
    }
    $record.failures=0; $record.nextCheck=[datetime]::UtcNow.AddMinutes(5).Ticks
    Receipt 'accepted'
    # Retain the confirmed pair alongside the immutable operator archive.
    Get-ChildItem -LiteralPath $local -File | Where-Object {
        $_.Name -cmatch '^([a-f0-9]{40})\.[a-f0-9]{64}\.tar$' -and $Matches[1] -notin @($status.active,$status.previous)
    } | ForEach-Object { Remove-Item -LiteralPath $_.FullName }
} finally { $lock.Dispose() }
