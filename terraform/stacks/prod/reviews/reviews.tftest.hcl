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

run "distinct_uploader_and_reader_tokens" {
  command = apply
  assert {
    condition = (
      output.uploader_connection.access_key_id != output.reader_connection.access_key_id &&
      output.uploader_connection.secret_access_key != output.reader_connection.secret_access_key
    )
    error_message = "Uploader and reader outputs must wire to distinct bucket-scoped tokens."
  }
}
