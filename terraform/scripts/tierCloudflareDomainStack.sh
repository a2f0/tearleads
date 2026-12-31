# shellcheck shell=bash
# Shared Terraform runner for tiered Cloudflare custom-domain stacks whose
# state is independent of server outputs (metrics and witness).

run_tier_cloudflare_domain_stack() {
  local repo_root="$1" stack_name="$2" tier="${3:-}" action="${4:-}"
  if [[ -z "$tier" || -z "$action" ]]; then
    echo "Usage: run-${stack_name}-stack.sh <staging|prod> <init|plan|apply|destroy|output> [terraform arguments...]" >&2
    return 1
  fi
  shift 4
  case "$tier" in
    staging | prod) ;;
    *)
      echo "ERROR: Unsupported ${stack_name} tier: $tier" >&2
      return 1
      ;;
  esac
  case "$action" in
    init | plan | apply | destroy | output) ;;
    *)
      echo "ERROR: Unsupported ${stack_name} action: $action" >&2
      return 1
      ;;
  esac
  if [[ "$tier:$action" == prod:destroy ]]; then
    echo "ERROR: Production ${stack_name} domains cannot be destroyed through this wrapper." >&2
    return 1
  fi
  load_secrets_env "$tier"
  export_tf_state_env
  validate_cloudflare_env
  validate_domain_env
  export TF_VAR_deployment_tier="$tier"
  local stack_dir="$repo_root/terraform/stacks/$tier/$stack_name"
  if [[ "$action" == init ]]; then
    terraform -chdir="$stack_dir" init -input=false -reconfigure "$@" >&2
    return
  fi
  terraform -chdir="$stack_dir" init -input=false -reconfigure >&2
  case "$action" in
    plan | apply | destroy) set -- -input=false "$@" ;;
  esac
  terraform -chdir="$stack_dir" "$action" "$@"
}
