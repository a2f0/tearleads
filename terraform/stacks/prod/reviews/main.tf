resource "cloudflare_r2_bucket" "reviews" {
  account_id = var.cloudflare_account_id
  name       = "tearleads-reviews-prod"
  location   = "enam"
  lifecycle {
    prevent_destroy = true
  }
}

module "reviews" {
  source                = "../../../modules/r2-object-storage"
  account_id            = var.cloudflare_account_id
  bucket_name           = cloudflare_r2_bucket.reviews.name
  download_cors_origins = []
  public_domain         = null
  create_read_token     = true
}
