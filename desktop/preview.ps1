# Local operator only. Never distribute this script, the service or the database to customers.
[CmdletBinding()]
param([switch]$Check)
$ErrorActionPreference = 'Stop'
$node = (Get-Command node.exe -CommandType Application -ErrorAction Stop).Source
if ([int](& $node -p 'parseInt(process.versions.node)') -lt 24) {
    throw 'Node.js 24 or newer is required.'
}
$server = Join-Path $PSScriptRoot 'service\server.mjs'
$admin = Join-Path $PSScriptRoot 'admin\index.html'
if (!(Test-Path -LiteralPath $server) -or !(Test-Path -LiteralPath $admin)) {
    throw 'Missing license service or admin UI.'
}
if ($Check) {
    & $node --check $server
    if ($LASTEXITCODE -ne 0) { throw 'Service syntax check failed.' }
    Write-Output 'Preview prerequisites OK. No service started.'
    return
}
$secret = Read-Host 'Local preview only. Enter a random admin key (32-256 ASCII characters, no spaces)' -AsSecureString
$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = $node
$start.Arguments = '"' + $server + '"'
$start.UseShellExecute = $false
$start.WorkingDirectory = $PSScriptRoot
$start.EnvironmentVariables.Remove('CANVAS_DESKTOP_ADMIN_KEY_FILE')
$start.EnvironmentVariables['CANVAS_DESKTOP_TRUST_PROXY'] = '0'
$start.EnvironmentVariables['CANVAS_DESKTOP_LICENSE_HOST'] = '127.0.0.1'
$start.EnvironmentVariables['CANVAS_DESKTOP_LICENSE_PORT'] = '8787'
$start.EnvironmentVariables['CANVAS_DESKTOP_ADMIN_PORT'] = '8788'
$start.EnvironmentVariables['CANVAS_DESKTOP_LICENSE_DB'] = Join-Path $PSScriptRoot '.data\preview.sqlite'
$pass = [System.Net.NetworkCredential]::new('', $secret).Password
if ($pass.Length -gt 256 -or $pass -cnotmatch '^[!-~]+$' -or $pass.Length -lt 32) {
    throw 'Use 32-256 visible ASCII characters, no spaces.'
}
$start.EnvironmentVariables['CANVAS_DESKTOP_ADMIN_KEY'] = $pass
$pass = $null
$secret.Dispose()
$service = [System.Diagnostics.Process]::Start($start)
$start.EnvironmentVariables.Remove('CANVAS_DESKTOP_ADMIN_KEY')
$service.WaitForExit()
if ($service.ExitCode -ne 0) { throw 'Preview stopped. Check local ports 8787/8788 and the database directory.' }
