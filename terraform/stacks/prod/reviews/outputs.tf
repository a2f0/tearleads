output "bucket" {
  description = "Private Cloudflare R2 bucket identity for raw review ledger events"
  value = {
    name       = cloudflare_r2_bucket.reviews.name
    account_id = var.cloudflare_account_id
  }
}

output "uploader_connection" {
  description = "Bucket-scoped R2 Item Write (read/write/delete) credentials for machines uploading review events via agent-tool reviews sync"
  sensitive   = true
  value = {
    bucket            = module.reviews.connection.bucket
    endpoint          = module.reviews.connection.endpoint
    region            = module.reviews.connection.region
    access_key_id     = module.reviews.connection.access_key_id
    secret_access_key = module.reviews.connection.secret_access_key
  }
}

output "reader_connection" {
  description = "Least-privilege bucket-scoped read-only credentials for the nightly Hermes aggregator"
  sensitive   = true
  value = {
    bucket            = module.reviews.read_connection.bucket
    endpoint          = module.reviews.read_connection.endpoint
    region            = module.reviews.read_connection.region
    access_key_id     = module.reviews.read_connection.access_key_id
    secret_access_key = module.reviews.read_connection.secret_access_key
  }
}
