locals {
  hostname_suffix = var.deployment_tier == "staging" ? "-staging" : ""
  metrics_host    = "metrics${local.hostname_suffix}.${var.domain}"
}

module "metrics" {
  source                = "../../../modules/cloudflare-website"
  cloudflare_account_id = var.cloudflare_account_id
  domain                = var.domain
  hostname              = local.metrics_host
  worker_name           = "tearleads-metrics-${var.deployment_tier}"
}
