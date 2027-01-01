#!/usr/bin/env sh
set -eu

ROOT_DIR="$(cd -- "$(dirname -- "$0")/../.." && pwd -P)"
# A fresh clone has no .secrets yet; link the shared store before dev.env is
# read or created, so a new real .secrets folder never blocks the link.
# shellcheck source=scripts/lib/secretsStore.sh
. "${ROOT_DIR}/scripts/lib/secretsStore.sh"
secrets_store_link "${ROOT_DIR}" >&2
LOCALSTACK_DIR="${ROOT_DIR}/scripts/localstack"
# shellcheck source=scripts/localstack/common.sh
. "${LOCALSTACK_DIR}/common.sh"
COMPOSE_FILE="${LOCALSTACK_DIR}/docker-compose.yml"
DEV_ENV_FILE="${ROOT_DIR}/.secrets/staging/dev.env"

upsert_env_value() {
  file_path="$1"
  key="$2"
  value="$3"

  tmp_file="$(mktemp)"
  awk -v key="${key}" -v value="${value}" '
    BEGIN { found = 0 }
    $0 ~ "^[[:space:]]*(export[[:space:]]+)?" key "[[:space:]]*=" {
      print key "=" value
      found = 1
      next
    }
    { print }
    END {
      if (!found) {
        print key "=" value
      }
    }
  ' "${file_path}" >"${tmp_file}"
  mv "${tmp_file}" "${file_path}"
}

sync_dev_env_values() {
  mkdir -p "$(dirname "${DEV_ENV_FILE}")"
  if [ ! -f "${DEV_ENV_FILE}" ]; then
    : >"${DEV_ENV_FILE}"
    chmod 600 "${DEV_ENV_FILE}" 2>/dev/null || true
    echo "Created ${DEV_ENV_FILE}."
  fi

  BLOB_OBJECT_STORE_VALUE="${BLOB_OBJECT_STORE:-s3}"
  BLOB_OBJECT_STORE_S3_BUCKET_VALUE="${BLOB_OBJECT_STORE_S3_BUCKET:-tearleads-blobs}"
  BLOB_OBJECT_STORE_S3_REGION_VALUE="${BLOB_OBJECT_STORE_S3_REGION:-us-east-1}"
  BLOB_OBJECT_STORE_S3_ENDPOINT_VALUE="${BLOB_OBJECT_STORE_S3_ENDPOINT:-http://127.0.0.1:4566}"
  BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID_VALUE="${BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID:-test}"
  BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY_VALUE="${BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY:-test}"
  BLOB_OBJECT_STORE_S3_FORCE_PATH_STYLE_VALUE="${BLOB_OBJECT_STORE_S3_FORCE_PATH_STYLE:-true}"

  upsert_env_value "${DEV_ENV_FILE}" "BLOB_OBJECT_STORE" "${BLOB_OBJECT_STORE_VALUE}"
  upsert_env_value "${DEV_ENV_FILE}" "BLOB_OBJECT_STORE_S3_BUCKET" "${BLOB_OBJECT_STORE_S3_BUCKET_VALUE}"
  upsert_env_value "${DEV_ENV_FILE}" "BLOB_OBJECT_STORE_S3_REGION" "${BLOB_OBJECT_STORE_S3_REGION_VALUE}"
  upsert_env_value "${DEV_ENV_FILE}" "BLOB_OBJECT_STORE_S3_ENDPOINT" "${BLOB_OBJECT_STORE_S3_ENDPOINT_VALUE}"
  upsert_env_value "${DEV_ENV_FILE}" "BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID" "${BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID_VALUE}"
  upsert_env_value "${DEV_ENV_FILE}" "BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY" "${BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY_VALUE}"
  upsert_env_value "${DEV_ENV_FILE}" "BLOB_OBJECT_STORE_S3_FORCE_PATH_STYLE" "${BLOB_OBJECT_STORE_S3_FORCE_PATH_STYLE_VALUE}"
}

wait_for_localstack() {
  retries=60
  while [ "${retries}" -gt 0 ]; do
    status_code="$(curl -s -o /dev/null -w '%{http_code}' "${BLOB_OBJECT_STORE_S3_ENDPOINT}/_localstack/health" || true)"
    if [ "${status_code}" = "200" ]; then
      return
    fi
    retries=$((retries - 1))
    sleep 1
  done

  echo "LocalStack did not become healthy at ${BLOB_OBJECT_STORE_S3_ENDPOINT}." >&2
  exit 1
}

ensure_bucket_exists() {
  if run_aws_cli s3api head-bucket --bucket "${BLOB_OBJECT_STORE_S3_BUCKET}" >/dev/null 2>&1; then
    return
  fi

  if [ "${BLOB_OBJECT_STORE_S3_REGION}" = "us-east-1" ]; then
    run_aws_cli s3api create-bucket --bucket "${BLOB_OBJECT_STORE_S3_BUCKET}" >/dev/null
    return
  fi

  run_aws_cli s3api create-bucket \
    --bucket "${BLOB_OBJECT_STORE_S3_BUCKET}" \
    --create-bucket-configuration "LocationConstraint=${BLOB_OBJECT_STORE_S3_REGION}" \
    >/dev/null
}

main() {
  if ! command -v curl >/dev/null 2>&1; then
    echo "curl is required to verify LocalStack health." >&2
    exit 1
  fi

  sync_dev_env_values
  load_local_s3_env "${DEV_ENV_FILE}"

  mkdir -p "${LOCALSTACK_DIR}/data"

  compose_cmd -f "${COMPOSE_FILE}" up -d localstack
  wait_for_localstack
  ensure_bucket_exists
  run_aws_cli s3api put-bucket-cors \
    --bucket "${BLOB_OBJECT_STORE_S3_BUCKET}" \
    --cors-configuration "$(cat "${LOCALSTACK_DIR}/blobTransferCors.json")"

  echo "Local S3 is ready at ${BLOB_OBJECT_STORE_S3_ENDPOINT}."
  echo "Bucket: ${BLOB_OBJECT_STORE_S3_BUCKET}"
  echo "Config written to ${DEV_ENV_FILE}."
}

main "$@"
