output "frontend_url" {
  description = "HTTPS origin for the frontend web app."
  value       = local.frontend_url
}

output "api_base_url" {
  description = "HTTP API base URL (no trailing slash)."
  value       = aws_apigatewayv2_api.this.api_endpoint
}

output "cloudfront_distribution_id" {
  description = "CloudFront distribution ID for cache invalidations (empty when enable_cloudfront = false)."
  value       = var.enable_cloudfront ? one(aws_cloudfront_distribution.this[*].id) : ""
}

output "user_pool_id" {
  description = "Cognito User Pool ID."
  value       = aws_cognito_user_pool.this.id
}

output "user_pool_client_id" {
  description = "Cognito Web App Client ID (PKCE)."
  value       = aws_cognito_user_pool_client.web.id
}

output "github_broker_client_id" {
  description = "Cognito GitHub broker App Client ID."
  value       = aws_cognito_user_pool_client.github_broker.id
}

output "cognito_domain_url" {
  description = "Cognito Hosted UI domain URL."
  value       = local.cognito_domain_url
}

output "vault_bucket" {
  description = "Private S3 bucket storing uploaded files."
  value       = aws_s3_bucket.vault.bucket
}

output "table_name" {
  description = "DynamoDB table storing file metadata, shares, and OAuth state/codes."
  value       = aws_dynamodb_table.vault.name
}

output "sns_topic_arn" {
  description = "SNS topic ARN receiving CloudWatch security alerts."
  value       = aws_sns_topic.security_alerts.arn
}

output "github_callback_url" {
  description = "Callback URL to register in your GitHub OAuth App."
  value       = "${aws_apigatewayv2_api.this.api_endpoint}/auth/github/callback"
}

output "frontend_config_json" {
  description = "JSON configuration written to config.js on the frontend bucket."
  value       = jsonencode(local.frontend_config)
}
