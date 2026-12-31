locals {
  hostname_suffix = var.deployment_tier == "staging" ? "-staging" : ""
  witness_host    = "witness${local.hostname_suffix}.${var.domain}"
}

module "witness" {
  source                = "../../../modules/cloudflare-website"
  cloudflare_account_id = var.cloudflare_account_id
  domain                = var.domain
  hostname              = local.witness_host
  worker_name           = "tearleads-witness-${var.deployment_tier}"
}
