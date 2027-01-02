#!/usr/bin/env bash
# Utførerens Linux-omslag (WP-EV8 del b). Kjøres av eieren selv på verten, aldri av cron, systemd, CI eller i en container. Tørrkjøring uten --apply --confirm <tenant_id>.
#   ops/release/release-exec.sh status
#   ops/release/release-exec.sh deploy --release <id> --stage canary|full [--with-migrations] [--apply --confirm tenant-<slug>]
#   ops/release/release-exec.sh rollback [--release <id>] [--apply --confirm tenant-<slug>]
#   ops/release/release-exec.sh discard-pending --release <id> [--apply --confirm tenant-<slug>]
# Se docs/runbooks/WPEV8_RELEASE_PLANE.md.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ -n "$(type -P node || true)" ] || { echo "node finnes ikke - utføreren trenger Node 22 på verten" >&2; exit 2; }
exec node "$HERE/release-exec.mjs" "$@"
