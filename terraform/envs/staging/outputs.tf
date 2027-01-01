output "site_bucket_name" {
  value       = module.site.bucket_name
  description = "Main site bucket. Set as the S3_BUCKET variable on the GitHub staging environment."
}

output "site_cloudfront_distribution_id" {
  value       = module.site.cloudfront_distribution_id
  description = "Main site distribution id. Set as CF_DIST_ID on the GitHub staging environment."
}

output "site_cloudfront_domain_name" {
  value       = module.site.cloudfront_distribution_domain_name
  description = "Main site cloudfront.net name, usable for validation before aliases are attached."
}

output "site_deploy_role_arn" {
  value       = module.site_deploy.role_arn
  description = "Main site deploy role. Set as the AWS_ROLE_ARN secret (not a variable) on the GitHub staging environment."
  sensitive   = true
}
