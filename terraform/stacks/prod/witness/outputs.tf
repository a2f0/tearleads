output "url" {
  description = "Public HTTPS base URL for the tier's Cloudflare C2SP witness Worker"
  value       = module.witness.url
}

output "worker_name" {
  description = "Cloudflare Worker service name serving the tier's C2SP witness"
  value       = module.witness.worker_name
}
