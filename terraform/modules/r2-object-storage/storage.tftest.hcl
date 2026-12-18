mock_provider "cloudflare" {}

variables {
  account_id  = "11111111111111111111111111111111"
  bucket_name = "tearleads-blobs-staging"
}

run "private_blobs" {
  command = plan
  assert {
    condition = (
      !cloudflare_r2_managed_domain.storage.enabled &&
      length(cloudflare_r2_custom_domain.downloads) == 0 &&
      length(cloudflare_account_token.read_objects) == 0 &&
      output.download_base_url == null &&
      output.read_connection == null
    )
    error_message = "Application blobs must have no public domain or extra read token by default."
  }
  assert {
    condition = (
      cloudflare_account_token.objects.policies[0].effect == "allow" &&
      length(cloudflare_account_token.objects.policies[0].permission_groups) == 1 &&
      cloudflare_account_token.objects.policies[0].permission_groups[0].id == "2efd5506f9c8494dacb1fa10a3e7d5b6" &&
      jsondecode(cloudflare_account_token.objects.policies[0].resources) == {
        "com.cloudflare.edge.r2.bucket.11111111111111111111111111111111_default_tearleads-blobs-staging" = "*"
      }
    )
    error_message = "Credentials must be scoped to object access in this bucket only."
  }
  assert {
    condition = (
      cloudflare_r2_bucket_lifecycle.storage.rules[0].enabled &&
      cloudflare_r2_bucket_lifecycle.storage.rules[0].abort_multipart_uploads_transition.condition.max_age == 604800 &&
      cloudflare_r2_bucket_lifecycle.storage.rules[0].delete_objects_transition == null
    )
    error_message = "Only abandoned multipart uploads should expire, after seven days."
  }
}

run "public_downloads" {
  command = plan
  variables {
    bucket_name = "tearleads-downloads-prod"
    public_domain = {
      hostname = "downloads.example.test"
      zone_id  = "22222222222222222222222222222222"
    }
  }
  assert {
    condition = (
      !cloudflare_r2_managed_domain.storage.enabled &&
      cloudflare_r2_custom_domain.downloads[0].enabled &&
      cloudflare_r2_custom_domain.downloads[0].min_tls == "1.2" &&
      cloudflare_r2_custom_domain.downloads[0].bucket_name == var.bucket_name &&
      output.download_base_url == "https://downloads.example.test"
    )
    error_message = "Downloads must use their configured HTTPS custom domain."
  }
}

run "signed_blob_transfer_cors" {
  command = plan
  variables {
    download_cors_origins = ["*"]
  }
  assert {
    condition = (
      cloudflare_r2_bucket_cors.downloads[0].bucket_name == var.bucket_name &&
      toset(cloudflare_r2_bucket_cors.downloads[0].rules[0].allowed.origins) == toset(["*"]) &&
      toset(cloudflare_r2_bucket_cors.downloads[0].rules[0].allowed.methods) == toset(["GET", "PUT"]) &&
      contains(cloudflare_r2_bucket_cors.downloads[0].rules[0].allowed.headers, "Content-MD5") &&
      contains(cloudflare_r2_bucket_cors.downloads[0].rules[0].expose_headers, "ETag") &&
      cloudflare_r2_bucket_cors.downloads[0].rules[0].max_age_seconds == 300 &&
      !cloudflare_r2_managed_domain.storage.enabled &&
      length(cloudflare_r2_custom_domain.downloads) == 0
    )
    error_message = "Browser blob transfers require GET/PUT CORS without making the bucket public."
  }
}

run "private_bucket_with_read_token" {
  command = plan
  variables {
    bucket_name       = "tearleads-reviews-prod"
    create_read_token = true
  }
  assert {
    condition = (
      !cloudflare_r2_managed_domain.storage.enabled &&
      length(cloudflare_r2_custom_domain.downloads) == 0 &&
      length(cloudflare_r2_bucket_cors.downloads) == 0 &&
      output.download_base_url == null
    )
    error_message = "Private review storage must have no public domain, managed domain, or CORS policy."
  }
  assert {
    condition = (
      length(cloudflare_account_token.read_objects) == 1 &&
      cloudflare_account_token.read_objects[0].policies[0].effect == "allow" &&
      length(cloudflare_account_token.read_objects[0].policies[0].permission_groups) == 1 &&
      cloudflare_account_token.read_objects[0].policies[0].permission_groups[0].id == "6a018a9f2fc74eb6b293b0c548f38b39" &&
      jsondecode(cloudflare_account_token.read_objects[0].policies[0].resources) == {
        "com.cloudflare.edge.r2.bucket.11111111111111111111111111111111_default_tearleads-reviews-prod" = "*"
      }
    )
    error_message = "Read token must hold read-only R2 item permission scoped strictly to this bucket."
  }
}

run "private_bucket_distinct_token_outputs" {
  command = apply
  variables {
    bucket_name       = "tearleads-reviews-prod"
    create_read_token = true
  }
  assert {
    condition = (
      output.connection.access_key_id == cloudflare_account_token.objects.id &&
      output.read_connection.access_key_id == cloudflare_account_token.read_objects[0].id &&
      output.connection.access_key_id != output.read_connection.access_key_id
    )
    error_message = "Write and read connection outputs must wire to their own distinct account tokens."
  }
}
