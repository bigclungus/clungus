#requires -Version 7.3
[CmdletBinding()]
param(
    [string] $Config = '.clungus/vbox-deploy.json',
    [switch] $Plan,
    [switch] $Replace,
    [switch] $RuntimeOnly,
    [switch] $ForcePowerOff
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandArgumentPassing = 'Standard'
$PSNativeCommandUseErrorActionPreference = $false
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
function Path-FromRepo([string] $Path) {
    if ([string]::IsNullOrWhiteSpace($Path)) { throw 'A required path is empty in the deployment profile.' }
    [IO.Path]::GetFullPath($Path, $repo)
}
function Native([string] $Executable, [string[]] $Arguments) {
    & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$([IO.Path]::GetFileName($Executable)) exited with code $LASTEXITCODE" }
}
function VBox([string[]] $Arguments) { Native $vboxExe $Arguments }
function Check-Digest([string] $File, [string] $Digest, [string] $Algorithm = 'SHA256') {
    if ((Get-FileHash -LiteralPath $File -Algorithm $Algorithm).Hash -ne $Digest) {
        throw "Unexpected $Algorithm checksum for $File. Restore the pinned artifact."
    }
}
function Require-Input([string] $File, [string] $Role) {
    if (-not (Test-Path -LiteralPath $File -PathType Leaf)) {
        if ($Plan) { Write-Host "Missing $Role at $File"; return }
        throw "Missing $Role at $File"
    }
}
function Read-GatewaySettings([string] $File) {
    $settings = @{}
    foreach ($line in [IO.File]::ReadLines($File)) {
        if ($line -match '^\s*(DISCORD_TOKEN|CLUNGUS_DISCORD_CHANNEL_IDS)\s*=\s*(.*)$') {
            $key, $value = $Matches[1], $Matches[2].Trim()
            if ($value -match '^"([^"]*)"\s*(?:#.*)?$' -or $value -match "^'([^']*)'\s*(?:#.*)?$") {
                $value = $Matches[1]
            } else { $value = ($value -replace '\s*#.*$', '').Trim() }
            $settings[$key] = $value
        }
    }
    return $settings
}
function Ensure-Image {
    $url = "https://stable.release.flatcar-linux.net/amd64-usr/$($cfg.imageVersion)"
    foreach ($item in @(@($ovf, $cfg.ovfSha256), @($vmdk, $cfg.vmdkSha256))) {
        $file, $sum = $item
        if (Test-Path -LiteralPath $file) { Check-Digest $file $sum; continue }
        if ($Plan) { Write-Host "Would fetch and verify $file from $url"; continue }
        $null = [IO.Directory]::CreateDirectory($imageDir)
        $part = "$file.$([guid]::NewGuid()).part"
        try {
            $leaf = [IO.Path]::GetFileName($file)
            if ($file -eq $ovf) {
                Invoke-WebRequest "$url/$leaf" -OutFile $part
            } else {
                $packed = "$vmdk.bz2"
                if (-not (Test-Path -LiteralPath $packed)) {
                    $download = "$part.bz2"
                    try {
                        Invoke-WebRequest "$url/$leaf.bz2" -OutFile $download
                        Check-Digest $download $cfg.compressedSha512 'SHA512'
                        [IO.File]::Move($download, $packed)
                    } finally { [IO.File]::Delete($download) }
                }
                Check-Digest $packed $cfg.compressedSha512 'SHA512'
                Native 'python' @('-c','import bz2,shutil,sys; f=bz2.open(sys.argv[1]); g=open(sys.argv[2],"xb"); shutil.copyfileobj(f,g,1024*1024); g.close()', $packed, $part)
            }
            Check-Digest $part $sum
            [IO.File]::Move($part, $file)
        } finally { [IO.File]::Delete($part) }
    }
    if ((Test-Path -LiteralPath $ovf) -and (Test-Path -LiteralPath $vmdk)) {
        [xml] $descriptor = Get-Content -Raw -LiteralPath $ovf
        $files = @($descriptor.SelectNodes('//*[local-name()="References"]/*[local-name()="File"]'))
        if ($files.Count -ne 1 -or $files[0].GetAttribute('href','http://schemas.dmtf.org/ovf/envelope/1') -cne [IO.Path]::GetFileName($vmdk)) {
            throw 'The pinned OVF must reference exactly the pinned sibling VMDK.'
        }
    }
}
function Save-State {
    $tmp = "$stateFile.new"
    [IO.File]::WriteAllText($tmp, ($state | ConvertTo-Json -Depth 5))
    [IO.File]::Move($tmp, $stateFile, $true)
}
function Vm-Info($Vm, [switch] $AllowAbsent) {
    $inventory = @(VBox @('list','vms'))
    $match = $inventory | Where-Object { $_ -match ('^"' + [regex]::Escape($Vm.name) + '" \{[\da-f-]+\}$') }
    if (-not $match) {
        if ($Vm.uuid -and ($inventory -match ("\{" + [regex]::Escape($Vm.uuid) + "\}$"))) {
            throw "Registered VM $($Vm.uuid) was renamed. Resolve its identity before continuing."
        }
        if ($Vm.uuid -and -not $AllowAbsent) { throw "Recorded guest $($Vm.uuid) disappeared. Use -Replace to rebuild its root." }
        return $null
    }
    $info = @{}
    foreach ($line in (VBox @('showvminfo',$Vm.name,'--machinereadable'))) {
        if ($line -match '^"?([^"=]+)"?="(.*)"$' -or $line -match '^([^=]+)=(\d+)$') { $info[$Matches[1]] = $Matches[2] }
    }
    $expected = Join-Path $machineDir "$($Vm.name)/$($Vm.name).vbox"
    if ([IO.Path]::GetFullPath($info.CfgFile.Replace('\\','\')) -ne [IO.Path]::GetFullPath($expected) -or
        ($Vm.uuid -and $Vm.uuid -ne $info.UUID)) {
        throw "VM identity or settings path mismatch for $($Vm.name)."
    }
    if (-not $Vm.uuid) { $Vm.uuid = $info.UUID; Save-State }
    return $info
}
function Work-Attachment($Info) { $Info['ClungusWork-ImageUUID-0-0'] }
function Assert-WorkOwner([string] $AllowedUuid) {
    $details = @(VBox @('showmediuminfo','disk',$workDisk))
    if ($details -match '^Child UUIDs:') { throw 'Work disk has a snapshot chain. Reconcile it before transfer.' }
    $users = @([regex]::Matches(($details -join "`n"),'\(UUID:\s*([\da-f-]+)\)', 'IgnoreCase') | ForEach-Object { $_.Groups[1].Value })
    if (@($users | Where-Object { $_ -ne $AllowedUuid }).Count) { throw 'Another registered VM or snapshot still owns the work VDI.' }
    if (-not $users -and -not ($details -match '^State:\s*created\s*$')) { throw 'Work VDI is locked or inaccessible.' }
}
function Ensure-Disk {
    if (-not (Test-Path -LiteralPath $workDisk)) {
        if ($state.diskUuid -or $state.initialized) { throw "The recorded work VDI is missing. Restore $workDisk before continuing." }
        VBox @('createmedium','disk',"--filename=$workDisk","--size=$($cfg.workDiskMiB)",'--format=VDI')
    }
    $details = @(VBox @('showmediuminfo','disk',$workDisk))
    $idLine = $details | Where-Object { $_ -match '^UUID:\s+' } | Select-Object -First 1
    $actual = [guid]::Parse(($idLine -replace '^UUID:\s+', '').Trim()).ToString()
    if ($state.diskUuid -and $state.diskUuid -ne $actual) { throw 'Work VDI identity changed. Resolve this with the retained state manifest.' }
    if (-not $state.diskUuid) { $state.diskUuid = $actual; Save-State }
}
function Test-RuntimeTopology([string] $RecordedSignature) {
    $pins = $RecordedSignature -split '/'
    if ($pins.Count -ne 6 -or $pins[2] -notmatch '^[a-f0-9]{64}$') { return $false }
    $pins[2] = $cfg.releaseSha256
    return ($pins -join '/') -eq $signature
}
function Changed-ProfileMessage([string] $RecordedSignature) {
    if (Test-RuntimeTopology $RecordedSignature) { return 'The runtime release changed. Use -RuntimeOnly to promote it on the running guest.' }
    return 'The appliance or guest settings changed. Use -Replace to rebuild the guest.'
}
function Assert-RuntimeTarget {
    if ($state.schema -ne 1 -or -not $state.initialized -or -not $state.active.uuid -or $state.pending) {
        throw 'Runtime promotion requires a fully provisioned active VM and no pending replacement.'
    }
    $uuidPattern = '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
    if ($state.fsUuid -cnotmatch $uuidPattern -or $state.diskUuid -cnotmatch $uuidPattern -or
        $state.owner -cnotmatch '^[a-f0-9]{32}$' -or $state.active.bootstrapId -cnotmatch '^[a-f0-9]{32}$') { throw 'Invalid recorded deployment identity.' }
    if (-not (Test-RuntimeTopology $state.active.signature)) { throw 'Runtime-only promotion cannot change the appliance, SSH port, CPU or memory.' }
    $info = Vm-Info $state.active
    if ([int]$info.cpus -ne $cfg.cpus -or [int]$info.memory -ne $cfg.memoryMiB -or
        "clungus,tcp,127.0.0.1,$($cfg.sshPort),,22" -notin $info.Values) { throw 'Live guest topology differs from the deployment profile.' }
    if ($info.VMState -ne 'running' -or (Work-Attachment $info) -ne $state.diskUuid) { throw 'The active VM must be running with its recorded work disk.' }
    $details = @(VBox @('showmediuminfo','disk',$workDisk))
    if (-not ($details -match ("^UUID:\s*" + [regex]::Escape($state.diskUuid) + "\s*$")) -or
        -not ($details -match ("^Capacity:\s*" + [int]$cfg.workDiskMiB + "\s+MBytes\s*$"))) {
        throw 'Runtime-only promotion cannot change the working disk or its capacity.'
    }
    Assert-WorkOwner $state.active.uuid
}
function Fence-Old($Vm) {
    $info = Vm-Info $Vm -AllowAbsent
    if (-not $info) { return } # Caller checks the medium owner before any new attachment.
    if ($info.VMState -notin @('poweroff','aborted')) {
        if ($info.VMState -eq 'running') {
            VBox @('controlvm',$Vm.uuid,'acpipowerbutton')
            $until = [datetime]::UtcNow.AddSeconds(90)
            do { Start-Sleep 2; $info = Vm-Info $Vm } until ($info.VMState -eq 'poweroff' -or [datetime]::UtcNow -ge $until)
        }
        if ($info.VMState -ne 'poweroff') {
            if (-not $ForcePowerOff -or $info.VMState -notin @('running','paused','stuck')) {
                throw "Old VM is $($info.VMState). Stop it or explicitly request -Replace -ForcePowerOff."
            }
            VBox @('controlvm',$Vm.uuid,'poweroff')
        }
    }
    $info = Vm-Info $Vm
    if ($info.VMState -notin @('poweroff','aborted')) { throw 'Old VM has not powered off.' }
    $attached = Work-Attachment $info
    if ($attached -and $attached -ne $state.diskUuid) { throw 'Unexpected disk in the old work slot.' }
    VBox @('modifyvm',$Vm.uuid,'--cable-connected1=off')
    if ($attached) { VBox @('storageattach',$Vm.uuid,'--storagectl=ClungusWork','--port=0','--device=0','--medium=none') }
    if (Work-Attachment (Vm-Info $Vm)) { throw 'Old VM still owns the work disk.' }
}
function Ensure-Guest($Vm) {
    $info = Vm-Info $Vm
    if (-not $info) {
        $settings = Join-Path $machineDir "$($Vm.name)/$($Vm.name).vbox"
        $null = [IO.Directory]::CreateDirectory($machineDir)
        VBox @('import',$ovf,'--vsys=0',"--vmname=$($Vm.name)","--basefolder=$machineDir","--settingsfile=$settings","--cpus=$($cfg.cpus)","--memory=$($cfg.memoryMiB)")
        $info = Vm-Info $Vm
        if (-not $info) { throw 'Import finished without the reserved guest name.' }
    }
    $attached = Work-Attachment $info
    if ($attached -and $attached -ne $state.diskUuid) { throw 'Unexpected disk in the new work slot.' }
    if ($info.VMState -eq 'running') {
        if ($attached -ne $state.diskUuid) { throw 'Running guest does not own the recorded work disk.' }
        return
    }
    if ($info.VMState -notin @('poweroff','aborted')) { throw "Guest must be powered off to configure it, found $($info.VMState)." }
    if ('ClungusWork' -notin $info.Values) {
        if ('IntelAhci' -in $info.Values) { throw 'Appliance already uses AHCI. Its work disk controller layout must be reviewed.' }
        VBox @('storagectl',$Vm.uuid,'--name=ClungusWork','--add=sata','--controller=IntelAhci','--portcount=1','--bootable=off')
    }
    if (-not $attached) { VBox @('storageattach',$Vm.uuid,'--storagectl=ClungusWork','--port=0','--device=0','--type=hdd',"--medium=$($state.diskUuid)") }
    VBox @('setextradata',$Vm.uuid,'VBoxInternal/Devices/ahci/0/Config/Port0/SerialNumber','CLUNGUS-WORK')
    $forward = "clungus,tcp,127.0.0.1,$($cfg.sshPort),,22"
    if ($forward -notin $info.Values) { VBox @('modifyvm',$Vm.uuid,"--nat-pf1=$forward") }
    VBox @('modifyvm',$Vm.uuid,'--cable-connected1=on')
    VBox @('guestproperty','set',$Vm.uuid,'/Ignition/Config',$ignition)
    VBox @('startvm',$Vm.uuid,'--type=headless')
}

function Provision($Vm) {
    $known = (Join-Path $stateDir "$($Vm.name).hosts").Replace('\','/')
    $hostCheck = if ($RuntimeOnly) { 'yes' } else { 'accept-new' }
    $sshOpts = @('-i',$sshKey,'-o','BatchMode=yes','-o','IdentitiesOnly=yes','-o',"StrictHostKeyChecking=$hostCheck",
        '-o',"UserKnownHostsFile=`"$known`"",'-o','ConnectTimeout=4',
        '-o','ServerAliveInterval=10','-o','ServerAliveCountMax=3')
    $destination = 'core@127.0.0.1'
    if ($RuntimeOnly) { $sshOpts += @('-o','UpdateHostKeys=no') }
    $sshArgs = $sshOpts + @('-p', [string]$cfg.sshPort, $destination)
    $ready = $false
    $until = [datetime]::UtcNow.AddMinutes(4)
    do {
        $token = & ssh @sshArgs 'cat /etc/clungus-bootstrap-id' 2>$null
        if ($LASTEXITCODE -eq 0) {
            if ($token -cne $Vm.bootstrapId) { throw 'Loopback SSH did not identify the expected booted guest.' }
            $ready = $true
        } else { Start-Sleep -Seconds 2 }
    } until ($ready -or [datetime]::UtcNow -ge $until)
    if (-not $ready) { throw "SSH did not become ready on 127.0.0.1:$($cfg.sshPort). Rerun after inspecting the guest console." }

    if ($RuntimeOnly) {
        $oldSha = ($Vm.signature -split '/')[2]
        $live = @(Native 'ssh' ($sshArgs + 'findmnt -n -o UUID --mountpoint /var/lib/clungus && readlink -f /opt/clungus/current'))
        if ($live.Count -ne 2 -or $live[0] -ne $state.fsUuid -or $live[1] -notin @("/opt/clungus/releases/$oldSha","/opt/clungus/releases/$($cfg.releaseSha256)")) {
            throw 'The mounted working filesystem or current runtime differs from the recorded release transition.'
        }
        if ($Plan) {
            Write-Host "Verified running VM, filesystem and release. Would promote $($cfg.releaseSha256) on the same guest, checking worker readiness before restarting an enabled gateway."
            return
        }
        $stage = '/home/core/clungus-runtime-stage'
        Native 'ssh' ($sshArgs + "install -d -m 0700 $stage")
        foreach ($entry in $stageFiles.GetEnumerator()) {
            Native 'scp' ($sshOpts + @('-P',[string]$cfg.sshPort,$entry.Value,"${destination}:$stage/$($entry.Key)"))
        }
        Native 'ssh' ($sshArgs + "cd $stage && sudo bash ./guest.sh runtime $($state.fsUuid) $($cfg.releaseSha256) $oldSha")
        return
    }
    $stage = '/home/core/clungus-stage'
    Native 'ssh' ($sshArgs + "umask 077 && install -d -m 0700 $stage && rm -f $stage/tailscale.authkey $stage/inference.json")
    try {
        foreach ($entry in $stageFiles.GetEnumerator()) {
            Native 'scp' ($sshOpts + @('-P',[string]$cfg.sshPort,$entry.Value,"${destination}:$stage/$($entry.Key)"))
        }
        $mode = if ($state.initialized) { 'reuse' } else { 'initialize' }
        Native 'ssh' ($sshArgs + "cd $stage && chmod 0600 *.env && sudo bash ./guest.sh $mode $($state.fsUuid) $($cfg.releaseSha256)")
    } finally {
        & ssh @sshArgs "rm -f $stage/tailscale.authkey $stage/worker.env $stage/gateway.env" | Out-Null
    }
}

$cfg = Get-Content -Raw -LiteralPath (Path-FromRepo $Config) | ConvertFrom-Json -AsHashtable
foreach ($name in 'ovfSha256','vmdkSha256','releaseSha256') {
    if ($cfg[$name] -notmatch '^[a-f0-9]{64}$') { throw "Invalid $name in deployment profile." }
}
if ($cfg.compressedSha512 -notmatch '^[a-f0-9]{128}$' -or $cfg.imageVersion -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid Flatcar version or compressed image pin.' }
if ($cfg.sshPort -notin (1..65535) -or $cfg.cpus -lt 1 -or $cfg.memoryMiB -lt 512 -or $cfg.workDiskMiB -lt 1024) { throw 'Invalid SSH port, CPU, memory, or disk size.' }
if ($ForcePowerOff -and -not $Replace) { throw 'Use -ForcePowerOff only with -Replace.' }
if ($RuntimeOnly -and $Replace) { throw 'Use either -RuntimeOnly or -Replace.' }

$vboxExe = Join-Path $env:ProgramFiles 'Oracle/VirtualBox/VBoxManage.exe'
if (-not (Test-Path -LiteralPath $vboxExe)) { $vboxExe = (Get-Command VBoxManage -CommandType Application).Source }
$vboxVersion = VBox @('--version')
$stateDir = Path-FromRepo $cfg.stateDir
$stateFile = Join-Path $stateDir 'deployment.json'
$machineDir = Join-Path $stateDir 'machines'
$sshKey = Join-Path $stateDir 'operator-ed25519'
$imageDir = Path-FromRepo $cfg.imageDir
$ovf = Join-Path $imageDir 'flatcar_production_virtualbox.ovf'
$vmdk = Join-Path $imageDir 'flatcar_production_virtualbox_image.vmdk'
$stageFiles = [ordered]@{
    'guest.sh' = Join-Path $PSScriptRoot 'guest.sh'
    'runtime.tar.gz' = Path-FromRepo $cfg.releaseFile
}
if (-not $RuntimeOnly) {
    foreach ($file in 'clungus-app','router.mjs','install-apps.sh','install-pocket-id.sh') {
        $stageFiles[$file] = Join-Path $repo "infra/apps/$file"
    }
    $stageFiles['worker.env'] = Path-FromRepo $cfg.workerEnv
    $stageFiles['gateway.env'] = Path-FromRepo $cfg.gatewayEnv
    if ($cfg.tailscaleAuthKeyFile) { $stageFiles['tailscale.authkey'] = Path-FromRepo $cfg.tailscaleAuthKeyFile }
    if ($cfg.inferenceConfigFile) { $stageFiles['inference.json'] = Path-FromRepo $cfg.inferenceConfigFile }
}
foreach ($entry in $stageFiles.GetEnumerator()) { Require-Input $entry.Value $entry.Key }
if (-not $RuntimeOnly -and (Test-Path -LiteralPath $stageFiles['gateway.env'] -PathType Leaf)) {
    $gatewaySettings = Read-GatewaySettings $stageFiles['gateway.env']
    $hasToken = -not [string]::IsNullOrWhiteSpace($gatewaySettings.DISCORD_TOKEN)
    $channels = @(([string]$gatewaySettings.CLUNGUS_DISCORD_CHANNEL_IDS -split ',') | Where-Object { $_.Trim() })
    if ($hasToken -and -not $channels.Count) {
        throw 'Gateway has a Discord token and no channel IDs. Set CLUNGUS_DISCORD_CHANNEL_IDS before starting or replacing the VM.'
    }
    if ($hasToken) { Write-Host "Discord gateway is configured for $($channels.Count) channel(s)." }
    else { Write-Host 'Worker-only configuration. Add a Discord token and channel IDs to enable the gateway.' }
}
if (Test-Path -LiteralPath $stageFiles['runtime.tar.gz']) { Check-Digest $stageFiles['runtime.tar.gz'] $cfg.releaseSha256 }
$signature = @($cfg.ovfSha256,$cfg.vmdkSha256,$cfg.releaseSha256,$cfg.sshPort,$cfg.memoryMiB,$cfg.cpus) -join '/'
Write-Host "VirtualBox $vboxVersion | Flatcar $($cfg.imageVersion) | $($cfg.cpus) vCPU | $($cfg.memoryMiB) MiB | SSH 127.0.0.1:$($cfg.sshPort)"
if ($RuntimeOnly) {
    # Open the existing deployment lock. A dry run only reads the manifest, VM and guest.
    $lock = [IO.File]::Open((Join-Path $stateDir 'deploy.lock'),'Open','Read','None')
    try {
        $state = Get-Content -Raw -LiteralPath $stateFile | ConvertFrom-Json -AsHashtable
        $workDisk = Join-Path $stateDir "work-$($state.owner).vdi"
        if (-not (Test-Path -LiteralPath $stageFiles['runtime.tar.gz'] -PathType Leaf)) { throw 'Pinned runtime archive is missing.' }
        Assert-RuntimeTarget
        Provision $state.active
        if (-not $Plan) {
            $state.active.signature = $signature
            Save-State
            & (Join-Path $PSScriptRoot 'RuntimeSupervisor.ps1') -Install -Config $Config
            Write-Host "Runtime $($cfg.releaseSha256) is ready on $($state.active.name)."
        }
    } finally { $lock.Dispose() }
    return
}
if ($Plan) {
    Ensure-Image
    $existing = $null
    if ((Test-Path -LiteralPath $ovf) -and (Test-Path -LiteralPath $vmdk)) {
        $settings = Join-Path $machineDir 'clungus-plan/clungus-plan.vbox'
        $null = VBox @('import',$ovf,'--dry-run','--vsys=0','--vmname=clungus-plan',"--basefolder=$machineDir","--settingsfile=$settings","--cpus=$($cfg.cpus)","--memory=$($cfg.memoryMiB)")
        Write-Host 'VirtualBox accepted the pinned appliance in import dry-run.'
    }
    if (Test-Path -LiteralPath $stateFile) {
        $existing = Get-Content -Raw -LiteralPath $stateFile | ConvertFrom-Json -AsHashtable
        Write-Host "Recorded active guest $($existing.active.name); pending guest $($existing.pending.name); work VDI $($existing.diskUuid)."
        if ($Replace) { Write-Host 'Would fence the recorded active guest before transferring the work disk.' }
        elseif ($existing.active -and $existing.active.signature -ne $signature -and -not $existing.pending) { Write-Host (Changed-ProfileMessage $existing.active.signature) }
    } else {
        Write-Host "First install would generate rescue SSH credentials and one persistent $($cfg.workDiskMiB) MiB VDI under $stateDir."
    }
    if ($cfg.tailscaleAuthKeyFile -and (Test-Path -LiteralPath $stageFiles['tailscale.authkey']) -and (Get-Item -LiteralPath $stageFiles['tailscale.authkey']).Length) {
        Write-Host 'A Tailscale enrollment key is staged for first login.'
    } elseif ($existing -and $existing.initialized) {
        Write-Host 'Will reuse the Tailscale identity on the work disk and verify its login in the guest.'
    } else {
        Write-Host 'First boot needs interactive Tailscale enrollment unless the work disk already holds a logged-in identity.'
    }
    Write-Host 'Plan complete. No VM or deployment state was changed.'
    return
}

$null = [IO.Directory]::CreateDirectory($stateDir)
$lock = [IO.File]::Open((Join-Path $stateDir 'deploy.lock'),'OpenOrCreate','ReadWrite','None')
try {
    Ensure-Image
    if (Test-Path -LiteralPath $stateFile) {
        $state = Get-Content -Raw -LiteralPath $stateFile | ConvertFrom-Json -AsHashtable
        if ($state.schema -ne 1 -or $state.owner -notmatch '^[a-f0-9]{32}$') { throw 'Invalid deployment manifest. Restore it from operator storage.' }
    } else {
        if (@(Get-ChildItem -LiteralPath $stateDir -Force | Where-Object Name -ne 'deploy.lock').Count) { throw 'Nonempty deployment directory without its manifest. Restore deployment.json before continuing.' }
        $state = [ordered]@{schema=1; owner=[guid]::NewGuid().ToString('N'); fsUuid=[guid]::NewGuid().ToString(); diskUuid=$null; initialized=$false; active=$null; pending=$null}
        Save-State
    }
    $workDisk = Join-Path $stateDir "work-$($state.owner).vdi"
    if (-not (Test-Path -LiteralPath $sshKey)) {
        if ($state.active -or $state.pending -or (Test-Path -LiteralPath "$sshKey.pub")) { throw 'Restore the recorded rescue SSH identity before proceeding.' }
        Native 'ssh-keygen' @('-q','-t','ed25519','-N','','-f',$sshKey,'-C','clungus-rescue')
    }
    $pubkey = (Get-Content -Raw -LiteralPath "$sshKey.pub").Trim()
    Ensure-Disk
    if ($Replace -and $state.pending -and $state.pending.uuid -and -not (Vm-Info $state.pending -AllowAbsent)) {
        # Its old root disappeared. Reserve a new root with the same persistent disk.
        $state.pending = $null
        Save-State
    }
    if ($state.pending -and $state.pending.signature -ne $signature) {
        if (-not $Replace) { throw 'A previous attempt still owns the transition. Rerun its profile or use -Replace to fence it and deploy another release.' }
        Fence-Old $state.pending
        $state.pending = $null
        Save-State
    }
    if (-not $state.pending -and (-not $state.active -or $Replace)) {
        $state.pending = [ordered]@{name=('clungus-' + [guid]::NewGuid().ToString('N').Substring(0,16)); uuid=$null; bootstrapId=[guid]::NewGuid().ToString('N'); signature=$signature}
        Save-State
    } elseif (-not $state.pending -and $state.active.signature -ne $signature) {
        throw (Changed-ProfileMessage $state.active.signature)
    }
    $candidate = if ($state.pending) { $state.pending } else { $state.active }
    $ignition = @{
        ignition=@{version='3.3.0'}
        passwd=@{users=@(@{name='core'; sshAuthorizedKeys=@($pubkey)})}
        storage=@{files=@(@{path='/etc/clungus-bootstrap-id'; mode=292; contents=@{source="data:,$($candidate.bootstrapId)"}})}
    } | ConvertTo-Json -Compress -Depth 9
    if ([Text.Encoding]::UTF8.GetByteCount($ignition) -ge 1024) { throw 'Flatcar Ignition data exceeds the VirtualBox guest property limit.' }
    if ($state.pending -and $state.active) { Fence-Old $state.active }
    Assert-WorkOwner $candidate.uuid
    Ensure-Guest $candidate
    Provision $candidate
    $state.active = $candidate
    $state.pending = $null
    $state.initialized = $true
    Save-State
    & (Join-Path $PSScriptRoot 'RuntimeSupervisor.ps1') -Install -Config $Config
    Write-Host "Clungus guest $($candidate.name) is provisioned. Work VDI $($state.diskUuid)."
} finally { $lock.Dispose() }
