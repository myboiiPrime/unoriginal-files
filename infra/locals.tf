locals {
  account_id = data.aws_caller_identity.current.account_id

  frontend_bucket_name  = "${var.project_name}-frontend-${local.account_id}"
  vault_bucket_name     = "${var.project_name}-vault-${local.account_id}"
  artifacts_bucket_name = "${var.project_name}-artifacts-${local.account_id}"

  google_enabled    = var.google_client_id != ""
  use_custom_domain = var.enable_cloudfront && var.custom_domain_name != "" && var.acm_certificate_arn != ""

  cognito_domain_prefix = var.cognito_domain_prefix != "" ? var.cognito_domain_prefix : "${var.project_name}-${local.account_id}"

  frontend_url       = var.enable_cloudfront ? (local.use_custom_domain ? "https://${var.custom_domain_name}" : "https://${one(aws_cloudfront_distribution.this[*].domain_name)}") : aws_apigatewayv2_api.this.api_endpoint
  cognito_domain_url = "https://${aws_cognito_user_pool_domain.this.domain}.auth.ap-south-1.amazoncognito.com"
  vault_bucket_host  = "https://${aws_s3_bucket.vault.bucket}.s3.ap-south-1.amazonaws.com"

  max_upload_bytes = 104857600

  frontend_config = {
    region           = var.region
    apiBaseUrl       = aws_apigatewayv2_api.this.api_endpoint
    cognitoDomain    = local.cognito_domain_url
    userPoolId       = aws_cognito_user_pool.this.id
    userPoolClientId = aws_cognito_user_pool_client.web.id
    redirectUri      = "${local.frontend_url}/callback.html"
    logoutUri        = "${local.frontend_url}/"
    googleEnabled    = local.google_enabled
    githubEnabled    = true
    maxUploadBytes   = local.max_upload_bytes
  }
}
