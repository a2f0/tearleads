#!/usr/bin/env sh
# Shared LocalStack / local S3 helpers sourced by scripts/localstack/*.sh.

read_env_value() {
  file_path="$1"
  key="$2"

  if [ ! -f "${file_path}" ]; then
    return 1
  fi

  awk -v key="${key}" '
    $0 ~ "^[[:space:]]*(export[[:space:]]+)?" key "[[:space:]]*=" {
      line = $0
      sub(/^[[:space:]]*(export[[:space:]]+)?/, "", line)
      sub("^" key "[[:space:]]*=", "", line)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", line)
      if (line ~ /^".*"$/ || line ~ /^\047.*\047$/) {
        line = substr(line, 2, length(line) - 2)
      }
      print line
      found = 1
      exit
    }
    END {
      if (!found) {
        exit 1
      }
    }
  ' "${file_path}"
}

compose_cmd() {
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    docker compose "$@"
    return
  fi

  if command -v docker-compose >/dev/null 2>&1; then
    docker-compose "$@"
    return
  fi

  echo "Docker Compose is required (docker compose or docker-compose)." >&2
  exit 1
}

normalize_endpoint_for_docker() {
  endpoint="$1"
  case "${endpoint}" in
    http://127.0.0.1:*|https://127.0.0.1:*|http://localhost:*|https://localhost:*)
      printf '%s\n' "${endpoint}" | sed 's#127\.0\.0\.1#host.docker.internal#; s#localhost#host.docker.internal#'
      ;;
    *)
      printf '%s\n' "${endpoint}"
      ;;
  esac
}

load_local_s3_env() {
  env_file="$1"
  BLOB_OBJECT_STORE_S3_BUCKET="$(read_env_value "${env_file}" "BLOB_OBJECT_STORE_S3_BUCKET" || true)"
  BLOB_OBJECT_STORE_S3_REGION="$(read_env_value "${env_file}" "BLOB_OBJECT_STORE_S3_REGION" || true)"
  BLOB_OBJECT_STORE_S3_ENDPOINT="$(read_env_value "${env_file}" "BLOB_OBJECT_STORE_S3_ENDPOINT" || true)"
  BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID="$(read_env_value "${env_file}" "BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID" || true)"
  BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY="$(read_env_value "${env_file}" "BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY" || true)"

  BLOB_OBJECT_STORE_S3_BUCKET="${BLOB_OBJECT_STORE_S3_BUCKET:-tearleads-blobs}"
  BLOB_OBJECT_STORE_S3_REGION="${BLOB_OBJECT_STORE_S3_REGION:-us-east-1}"
  BLOB_OBJECT_STORE_S3_ENDPOINT="${BLOB_OBJECT_STORE_S3_ENDPOINT:-http://127.0.0.1:4566}"
  BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID="${BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID:-test}"
  BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY="${BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY:-test}"
}

run_aws_cli() {
  if command -v aws >/dev/null 2>&1; then
    AWS_ACCESS_KEY_ID="${BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID}" \
      AWS_SECRET_ACCESS_KEY="${BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY}" \
      AWS_DEFAULT_REGION="${BLOB_OBJECT_STORE_S3_REGION}" \
      aws --endpoint-url "${BLOB_OBJECT_STORE_S3_ENDPOINT}" "$@"
    return
  fi

  if ! command -v docker >/dev/null 2>&1; then
    echo "Need either aws CLI or Docker installed to manage local S3 ${LOCALSTACK_AWS_TARGET:-buckets}." >&2
    exit 1
  fi

  docker_endpoint="$(normalize_endpoint_for_docker "${BLOB_OBJECT_STORE_S3_ENDPOINT}")"
  docker run --rm \
    --add-host=host.docker.internal:host-gateway \
    -e AWS_ACCESS_KEY_ID="${BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID}" \
    -e AWS_SECRET_ACCESS_KEY="${BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY}" \
    -e AWS_DEFAULT_REGION="${BLOB_OBJECT_STORE_S3_REGION}" \
    amazon/aws-cli:2.36.40 \
    --endpoint-url "${docker_endpoint}" "$@"
}
