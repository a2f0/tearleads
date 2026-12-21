#!/usr/bin/env bash
# Resolve and freshness-check the external reviews summary before metrics builds
# or full-tier deployments.
set -euo pipefail
SCRIPT_DIR="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
exec "$SCRIPT_DIR/checkExternalFeed.sh" reviews "$@"
