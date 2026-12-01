variable "cloudflare_api_token" {
  description = "Cloudflare API token"
  type        = string
  sensitive   = true
}

variable "cloudflare_account_id" {
  description = "Cloudflare account ID"
  type        = string
}

variable "domain" {
  description = "Cloudflare zone name for the metrics hostname"
  type        = string
}

variable "deployment_tier" {
  description = "Deployment tier used in the Worker name and metrics hostname"
  type        = string
  default     = "staging"

  validation {
    condition     = contains(["prod", "staging"], var.deployment_tier)
    error_message = "deployment_tier must be prod or staging."
  }
}
