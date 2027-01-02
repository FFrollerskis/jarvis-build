# Utforerens Windows-omslag (WP-EV8 del b). Kjores av eieren selv pa verten, aldri fra Task Scheduler, CI eller en container. Torrkjoring uten --apply --confirm <tenant_id>.
#   ops\release\release-exec.ps1 status
#   ops\release\release-exec.ps1 deploy --release <id> --stage canary|full [--with-migrations] [--apply --confirm tenant-<slug>]
#   ops\release\release-exec.ps1 rollback [--release <id>] [--apply --confirm tenant-<slug>]
#   ops\release\release-exec.ps1 discard-pending --release <id> [--apply --confirm tenant-<slug>]
# Se docs/runbooks/WPEV8_RELEASE_PLANE.md. ASCII-only, med vilje (Windows PowerShell 5.1 uten BOM).
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { [Console]::Error.WriteLine("node finnes ikke - utforeren trenger Node 22 pa verten"); exit 2 }
& node (Join-Path $here "release-exec.mjs") @args
exit $LASTEXITCODE
