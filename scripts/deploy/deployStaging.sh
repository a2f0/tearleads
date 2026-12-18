#!/usr/bin/env bash
# Full staging deployment for Tearleads (delegates to scripts/deploy/deployTier.sh).
set -euo pipefail
for name in $(git rev-parse --local-env-vars); do unset "$name"; done
REPO_ROOT="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
exec "${REPO_ROOT}/scripts/deploy/deployTier.sh" staging "$@"
