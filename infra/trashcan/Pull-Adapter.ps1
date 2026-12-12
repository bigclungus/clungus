# Compatible with the system Windows PowerShell used by Task Scheduler.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$stateDir = Join-Path $repo '.clungus/adapter-pickup'
[void][IO.Directory]::CreateDirectory($stateDir)
$lock = [IO.File]::Open((Join-Path $stateDir 'pickup.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
try {
    $deployment = Get-Content (Join-Path $repo '.clungus/vbox/deployment.json') -Raw | ConvertFrom-Json
    $profile = Get-Content (Join-Path $repo '.clungus/vbox-deploy.json') -Raw | ConvertFrom-Json
    $vm = $deployment.active.name
    if ($vm -notmatch '^clungus-[a-zA-Z0-9-]+$') { throw 'Invalid active VM' }
    $sshDir = Join-Path $repo '.clungus/vbox'
    $hostsFile = (Join-Path $sshDir "$vm.hosts").Replace('\','/')
    $opts = @('-i',(Join-Path $sshDir 'operator-ed25519'),'-o','BatchMode=yes','-o','IdentitiesOnly=yes',
        '-o','StrictHostKeyChecking=yes','-o',"UserKnownHostsFile=`"$hostsFile`"",'-o','ConnectTimeout=8')
    $hostAddr = 'core@127.0.0.1'
    $remoteDir = '/home/core/clungus-adapters'
    $status = & ssh.exe -p $profile.sshPort @opts $hostAddr "cat $remoteDir/latest.json"
    if ($LASTEXITCODE) { throw 'Cannot read the manifest from the pinned VM' }
    $manifest = $status | Out-String | ConvertFrom-Json
    if ($manifest.version -cnotmatch '^v[1-9][0-9]{0,8}$' -or
        $manifest.file -cne "clungus-a3b-$($manifest.version).gguf" -or
        $manifest.sha256 -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid adapter manifest' }
    $editedBase = 'OpenUncensored/Qwen4-35B-A3B-Uncensored'
    $base = 'Qwen/Qwen4-35B-A3B'
    if ($manifest.PSObject.Properties['base']) {
        if ($manifest.base -isnot [string] -or $manifest.base -cnotin @($base,$editedBase)) {
            throw 'Unsupported adapter base'
        }
        $base = $manifest.base
    }
    if ($manifest.version -ceq 'v5' -and $base -cne $editedBase) { throw 'v5 requires the explicit OpenUncensored base' }
    if ($manifest.version -cmatch '^v[1-4]$' -and $base -ceq $editedBase) { throw 'Versions v1 through v4 use stock Qwen4' }
    $receipt = Join-Path $stateDir 'published.json'
    if (Test-Path -LiteralPath $receipt) {
        $last = Get-Content $receipt -Raw | ConvertFrom-Json
        if ($last.model -ceq "clungus-a3b-$($manifest.version)") {
            if ($last.sha256 -cne $manifest.sha256) { throw 'Published adapter version was reused with a new digest' }
            $lastBase = if ($last.PSObject.Properties['base']) { $last.base } else { 'Qwen/Qwen4-35B-A3B' }
            if ($lastBase -cne $base) { throw 'Published adapter version was reused with a different base' }
            return
        }
    }
    $download = Join-Path $stateDir 'candidate.gguf'
    & scp.exe -q -P $profile.sshPort @opts "${hostAddr}:$remoteDir/$($manifest.file)" $download
    if ($LASTEXITCODE) { throw 'Adapter download failed' }
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $download).Hash.ToLowerInvariant() -cne $manifest.sha256) {
        throw 'Downloaded adapter differs from the manifest'
    }
    $result = & wsl.exe -d Ubuntu --cd $stateDir -u root -e /usr/bin/python3 /usr/local/libexec/clungus-publish-adapter.py $manifest.version $manifest.sha256 candidate.gguf --base $base
    if ($LASTEXITCODE) { throw 'Publication failed; the next scheduled run will retry' }
    $verified = $result | Out-String | ConvertFrom-Json
    if ($verified.sha256 -cne $manifest.sha256 -or $verified.model -cne "clungus-a3b-$($manifest.version)" -or $verified.base -cne $base) {
        throw 'Unexpected publisher receipt'
    }
    $tempReceipt = "$receipt.new"
    [IO.File]::WriteAllText($tempReceipt, ($verified | ConvertTo-Json))
    if ([IO.File]::Exists($receipt)) { [IO.File]::Replace($tempReceipt,$receipt,"$receipt.previous") }
    else { [IO.File]::Move($tempReceipt,$receipt) }
    $result
} finally {
    $lock.Dispose()
}
