variable "account_id" {
  description = "Cloudflare account owning the bucket"
  type        = string
}
variable "bucket_name" {
  description = "Bucket owned by the environment stack"
  type        = string
}
variable "download_cors_origins" {
  description = "Browser origins allowed for signed blob transfers; empty omits CORS management"
  type        = list(string)
  default     = []
}
variable "public_domain" {
  description = "Public download hostname and zone; null keeps application blobs private"
  type = object({
    hostname = string
    zone_id  = string
  })
  default = null
}
variable "create_read_token" {
  description = "Create a second bucket-scoped read-only R2 token for consumers such as metric aggregators"
  type        = bool
  default     = false
}
