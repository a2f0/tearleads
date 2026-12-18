mock_provider "cloudflare" {}

variables {
  cloudflare_api_token  = "test-token"
  cloudflare_account_id = "22222222222222222222222222222222"
}

run "private_reviews_bucket" {
  command = plan
  assert {
    condition = (
      cloudflare_r2_bucket.reviews.name == "tearleads-reviews-prod" &&
      cloudflare_r2_bucket.reviews.location == "enam" &&
      output.bucket.name == "tearleads-reviews-prod" &&
      output.bucket.account_id == "22222222222222222222222222222222"
    )
    error_message = "Production reviews bucket must be named tearleads-reviews-prod in enam."
  }
  assert {
    condition = (
      module.reviews.download_base_url == null &&
      output.uploader_connection.bucket == "tearleads-reviews-prod" &&
      output.uploader_connection.endpoint == "https://22222222222222222222222222222222.r2.cloudflarestorage.com" &&
      output.reader_connection.bucket == "tearleads-reviews-prod" &&
      output.reader_connection.endpoint == "https://22222222222222222222222222222222.r2.cloudflarestorage.com"
    )
    error_message = "Private reviews stack must expose uploader and reader R2 connections without a public domain."
  }
}
