# kono.ps1 — PowerShell wrapper for the KONO test CLI (cli/kono.ts).
#
# Zero config: defaults KONO_URL to the live router. Set KONO_KEY and
# KONO_ADMIN_SECRET in your environment (never in this file):
#   $env:KONO_KEY = "<router key>"
#   $env:KONO_ADMIN_SECRET = "<admin secret>"
# Then:  .\cli\kono.ps1 health
#        .\cli\kono.ps1 chat "hello" --lane fast
#        .\cli\kono.ps1 test
$ErrorActionPreference = "Stop"

if (-not $env:KONO_URL) { $env:KONO_URL = "https://kono-router.onrender.com" }

$deno = Get-Command deno -ErrorAction SilentlyContinue
if ($deno) {
    $denoExe = $deno.Source
} elseif (Test-Path "$HOME\.deno\bin\deno.exe") {
    $denoExe = "$HOME\.deno\bin\deno.exe"
} else {
    Write-Error "deno not found. Install it: irm https://deno.land/install.ps1 | iex"
    exit 2
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
& $denoExe run --allow-net --allow-env (Join-Path $scriptDir "kono.ts") @args
exit $LASTEXITCODE
