#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/admin/designateOperatorOrg.sh <dev|staging|prod> <organization-id> [--replace]

Makes an organization the operator organization, using the API CLI's
designate-operator-org command. Administrators of the operator organization
hold root (the /root operator routes and root console), and grant and revoke it
by adding and removing administrators. The organization must not be
anyone's personal organization or be funded by a payment provider. Replacing
an organization that is already designated needs --replace. The designation,
and the grants and revokes it implies, are recorded in the root audit trail;
designating the current organization again changes nothing.

With dev, the CLI uses the inherited Postgres environment or the development
defaults. With staging or prod, it uses the tier's migration login from its
Postgres Terraform stack output, as the API deploy does.
EOF
}

main() {
  if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
    usage
    return 0
  fi
  if [[ $# -lt 2 || $# -gt 3 ]]; then
    usage >&2
    return 1
  fi

  local tier="$1"
  local organization_id="$2"
  local -a cli_args=("$organization_id")
  if [[ $# -eq 3 ]]; then
    if [[ "$3" != "--replace" ]]; then
      usage >&2
      return 1
    fi
    cli_args+=("--replace")
  fi
  case "$tier" in
    dev | staging | prod) ;;
    *)
      usage >&2
      return 1
      ;;
  esac
  # The CLI validates fully; checking the shape first keeps a typo from loading
  # the tier's secrets and writing its database login to disk.
  local organization_pattern='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  if [[ ! "$organization_id" =~ $organization_pattern ]]; then
    echo "Error: Expected a lowercase organization UUID" >&2
    return 1
  fi

  local repo_root
  unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
  repo_root="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"

  if [[ "$tier" == dev ]]; then
    cd "$repo_root/packages/api-cli"
    exec bun src/index.ts designate-operator-org "${cli_args[@]}"
  fi

  umask 077
  local connection_json
  connection_json="$(mktemp "${TMPDIR:-/tmp}/tearleads-${tier}-postgres-XXXXXX")"
  # The trap runs after main returns, so it must capture the path now.
  # shellcheck disable=SC2064
  trap "rm -f '$connection_json'" EXIT
  "$repo_root/terraform/scripts/run-postgres-stack.sh" "$tier" output -json api_connection >"$connection_json"

  (
    # The password assignment must not appear in a traced run; the subshell
    # keeps the change local.
    if [[ "$-" == *x* ]]; then
      set +x
    fi
    # The shared database module prefers a connection URL over the parts, so an
    # inherited development URL must not steer the change elsewhere.
    unset DATABASE_URL POSTGRES_URL PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE
    cd "$repo_root/packages/api-cli"
    export NODE_ENV=production
    export API_DATABASE=postgres
    export POSTGRES_HOST POSTGRES_PORT POSTGRES_USER POSTGRES_PASSWORD POSTGRES_DATABASE
    POSTGRES_HOST="$(jq -r '.postgres_host // ""' "$connection_json")"
    POSTGRES_PORT="$(jq -r '.postgres_migration_port // ""' "$connection_json")"
    POSTGRES_USER="$(jq -r '.postgres_migration_user // ""' "$connection_json")"
    POSTGRES_PASSWORD="$(jq -r '.postgres_migration_password // ""' "$connection_json")"
    POSTGRES_DATABASE="$(jq -r '.postgres_db // ""' "$connection_json")"
    export POSTGRES_SSL=true
    export POSTGRES_SSL_REJECT_UNAUTHORIZED=true
    exec bun src/index.ts designate-operator-org "${cli_args[@]}"
  )
}

main "$@"
