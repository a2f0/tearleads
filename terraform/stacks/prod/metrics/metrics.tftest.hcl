mock_provider "cloudflare" {}

variables {
  cloudflare_api_token  = "test-token"
  cloudflare_account_id = "22222222222222222222222222222222"
  domain                = "example.test"
}

run "production_metrics_domain" {
  command = plan
  variables {
    deployment_tier = "prod"
  }
  assert {
    condition = (
      output.worker_name == "tearleads-metrics-prod" &&
      output.url == "https://metrics.example.test"
    )
    error_message = "Production metrics must attach metrics.<domain> to tearleads-metrics-prod."
  }
}

run "staging_metrics_domain" {
  command = plan
  variables {
    deployment_tier = "staging"
  }
  assert {
    condition = (
      output.worker_name == "tearleads-metrics-staging" &&
      output.url == "https://metrics-staging.example.test"
    )
    error_message = "Staging metrics must attach metrics-staging.<domain> to tearleads-metrics-staging."
  }
}
