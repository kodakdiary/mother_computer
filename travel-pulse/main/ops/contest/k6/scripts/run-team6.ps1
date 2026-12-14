param(
    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string]$HotelCode,

    [Parameter(Mandatory = $true)]
    [ValidatePattern('^\d{4}-\d{2}-\d{2}$')]
    [string]$CheckIn,

    [Parameter(Mandatory = $true)]
    [ValidatePattern('^\d{4}-\d{2}-\d{2}$')]
    [string]$CheckOut,

    [switch]$AllowWrite
)

$ErrorActionPreference = 'Stop'
$Profile = 'tp-team6'
$Region = 'ap-northeast-1'
$ExpectedAccount = '496744632741'
$ExpectedDns = 'tp-team6-1136688930.ap-northeast-1.elb.amazonaws.com'

if (-not $AllowWrite) {
    throw 'Use -AllowWrite to authorize one team6 test booking.'
}
$K6 = (Get-Command k6.exe -CommandType Application -ErrorAction Stop).Source
$Account = aws sts get-caller-identity --profile $Profile --query Account --output text
if ($LASTEXITCODE -ne 0 -or ([string]$Account).Trim() -cne $ExpectedAccount) {
    throw 'AWS identity could not be verified for team6.'
}

$Dns = aws elbv2 describe-load-balancers --names tp-team6 --profile $Profile --region $Region --query 'LoadBalancers[0].DNSName' --output text
if ($LASTEXITCODE -ne 0 -or ([string]$Dns).Trim() -cne $ExpectedDns) {
    throw 'ALB DNS could not be verified for team6.'
}
$BaseUrl = "http://$ExpectedDns"
foreach ($Endpoint in @('/api/health', '/api/hotels')) {
    $Status = curl.exe -4 --silent --show-error --connect-timeout 5 --max-time 15 --output NUL --write-out '%{http_code}' "$BaseUrl$Endpoint"
    if ($LASTEXITCODE -ne 0 -or $Status -ne '200') {
        throw "team6 preflight failed for $Endpoint (HTTP $Status)."
    }
}

$RepoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../../..')).Path
$RunId = ([DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss')) + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
$OutDir = Join-Path $RepoRoot "ops/.out/k6/team6/$RunId"
$null = New-Item -ItemType Directory -Path $OutDir
$Scenario = Join-Path $PSScriptRoot '../scenarios/booking-smoke.js'
$Metrics = Join-Path $OutDir 'metrics.json'
$Summary = Join-Path $OutDir 'summary.json'
$Log = Join-Path $OutDir 'execution.log'

Write-Host "Run ID (UTC): $RunId"
Write-Host "Results: $OutDir"
$K6Arguments = @(
    'run', '--quiet', '--no-color', '--include-system-env-vars=false',
    '--log-format', 'raw', '--log-output', "file=$Log", '--out', "json=$Metrics",
    '-e', "BASE_URL=$BaseUrl", '-e', "RUN_ID=$RunId", '-e', "HOTEL_CODE=$HotelCode",
    '-e', "CHECK_IN=$CheckIn", '-e', "CHECK_OUT=$CheckOut", '-e', "SUMMARY_PATH=$Summary",
    '-e', 'ALLOW_WRITE=1', $Scenario
)
& $K6 @K6Arguments
$ExitCode = $LASTEXITCODE
Write-Host "k6 exit code: $ExitCode"

if ($ExitCode -ne 0) {
    throw "Scenario failed. Check $Log and reconcile any attempted booking before a new run."
}
foreach ($Result in @($Metrics, $Summary, $Log)) {
    if (-not (Test-Path -LiteralPath $Result -PathType Leaf) -or (Get-Item -LiteralPath $Result).Length -eq 0) {
        throw "Result missing: $Result. Check the booking before a new run."
    }
}
