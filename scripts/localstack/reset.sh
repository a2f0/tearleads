#!/usr/bin/env sh
set -eu

ROOT_DIR="$(cd -- "$(dirname -- "$0")/../.." && pwd -P)"
# A fresh clone has no .secrets yet; link the shared store before dev.env is
# read or created, so a new real .secrets folder never blocks the link.
# shellcheck source=scripts/lib/secretsStore.sh
. "${ROOT_DIR}/scripts/lib/secretsStore.sh"
secrets_store_link "${ROOT_DIR}" >&2
# shellcheck source=scripts/localstack/common.sh
. "${ROOT_DIR}/scripts/localstack/common.sh"
DEV_ENV_FILE="${ROOT_DIR}/.secrets/staging/dev.env"
# shellcheck disable=SC2034 # Read by run_aws_cli in scripts/localstack/common.sh.
LOCALSTACK_AWS_TARGET="objects"

main() {
  load_local_s3_env "${DEV_ENV_FILE}"

  if ! run_aws_cli s3api head-bucket --bucket "${BLOB_OBJECT_STORE_S3_BUCKET}" >/dev/null 2>&1; then
    echo "Bucket ${BLOB_OBJECT_STORE_S3_BUCKET} does not exist at ${BLOB_OBJECT_STORE_S3_ENDPOINT}; nothing to reset."
    exit 0
  fi

  echo "Deleting all objects from ${BLOB_OBJECT_STORE_S3_BUCKET} via ${BLOB_OBJECT_STORE_S3_ENDPOINT}..."
  run_aws_cli s3 rm "s3://${BLOB_OBJECT_STORE_S3_BUCKET}/" --recursive >/dev/null
  echo "Local S3 reset complete."
}

main "$@"
