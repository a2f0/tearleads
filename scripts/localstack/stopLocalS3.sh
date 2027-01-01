#!/usr/bin/env sh
set -eu

ROOT_DIR="$(cd -- "$(dirname -- "$0")/../.." && pwd -P)"
# shellcheck source=scripts/localstack/common.sh
. "${ROOT_DIR}/scripts/localstack/common.sh"
COMPOSE_FILE="${ROOT_DIR}/scripts/localstack/docker-compose.yml"

compose_cmd -f "${COMPOSE_FILE}" down
