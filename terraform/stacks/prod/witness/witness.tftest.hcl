mock_provider "cloudflare" {}

variables {
  cloudflare_api_token  = "test-token"
  cloudflare_account_id = "22222222222222222222222222222222"
  domain                = "example.test"
}

run "production_witness_domain" {
  command = plan
  variables {
    deployment_tier = "prod"
  }
  assert {
    condition = (
      output.worker_name == "tearleads-witness-prod" &&
      output.url == "https://witness.example.test"
    )
    error_message = "Production witness must attach witness.<domain> to tearleads-witness-prod."
  }
}

run "staging_witness_domain" {
  command = plan
  variables {
    deployment_tier = "staging"
  }
  assert {
    condition = (
      output.worker_name == "tearleads-witness-staging" &&
      output.url == "https://witness-staging.example.test"
    )
    error_message = "Staging witness must attach witness-staging.<domain> to tearleads-witness-staging."
  }
}
