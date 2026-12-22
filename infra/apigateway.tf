resource "aws_apigatewayv2_api" "this" {
  name          = "${var.project_name}-api"
  protocol_type = "HTTP"
  # Intentionally NO cors_configuration: CORS is answered by the vault-api Lambda
  # using FRONTEND_URL to avoid a CloudFront <-> API Gateway dependency cycle.
}

resource "aws_apigatewayv2_integration" "vault_api" {
  api_id                 = aws_apigatewayv2_api.this.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.this["vault-api"].invoke_arn
  integration_method     = "POST"
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_integration" "github_oauth" {
  api_id                 = aws_apigatewayv2_api.this.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.this["github-oauth"].invoke_arn
  integration_method     = "POST"
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_integration" "frontend_serve" {
  count = var.enable_cloudfront ? 0 : 1

  api_id                 = aws_apigatewayv2_api.this.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.this["frontend-serve"].invoke_arn
  integration_method     = "POST"
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_authorizer" "cognito" {
  api_id           = aws_apigatewayv2_api.this.id
  authorizer_type  = "JWT"
  identity_sources = ["$request.header.Authorization"]
  name             = "${var.project_name}-cognito-jwt"

  jwt_configuration {
    issuer = "https://cognito-idp.${var.region}.amazonaws.com/${aws_cognito_user_pool.this.id}"
    audience = [
      aws_cognito_user_pool_client.web.id,
      aws_cognito_user_pool_client.github_broker.id,
    ]
  }
}

locals {
  integration_ids = merge(
    {
      "vault-api"    = aws_apigatewayv2_integration.vault_api.id
      "github-oauth" = aws_apigatewayv2_integration.github_oauth.id
    },
    var.enable_cloudfront ? {} : {
      "frontend-serve" = one(aws_apigatewayv2_integration.frontend_serve[*].id)
    }
  )

  api_routes = merge(
    {
      "GET /health" = {
        integration_key = "vault-api"
        auth            = "NONE"
      }
      "OPTIONS /{proxy+}" = {
        integration_key = "vault-api"
        auth            = "NONE"
      }
      "POST /files/upload-url" = {
        integration_key = "vault-api"
        auth            = "JWT"
      }
      "POST /files/{fileId}/complete" = {
        integration_key = "vault-api"
        auth            = "JWT"
      }
      "GET /files" = {
        integration_key = "vault-api"
        auth            = "JWT"
      }
      "GET /files/{fileId}/download-url" = {
        integration_key = "vault-api"
        auth            = "JWT"
      }
      "DELETE /files/{fileId}" = {
        integration_key = "vault-api"
        auth            = "JWT"
      }
      "POST /files/{fileId}/share" = {
        integration_key = "vault-api"
        auth            = "JWT"
      }
      "GET /shares/{shareToken}" = {
        integration_key = "vault-api"
        auth            = "NONE"
      }
      "POST /shares/{shareToken}/download" = {
        integration_key = "vault-api"
        auth            = "NONE"
      }
      "GET /auth/github/start" = {
        integration_key = "github-oauth"
        auth            = "NONE"
      }
      "GET /auth/github/callback" = {
        integration_key = "github-oauth"
        auth            = "NONE"
      }
      "POST /auth/github/exchange" = {
        integration_key = "github-oauth"
        auth            = "NONE"
      }
    },
    var.enable_cloudfront ? {} : {
      "GET /" = {
        integration_key = "frontend-serve"
        auth            = "NONE"
      }
      "GET /{proxy+}" = {
        integration_key = "frontend-serve"
        auth            = "NONE"
      }
    }
  )
}

resource "aws_apigatewayv2_route" "this" {
  for_each = local.api_routes

  api_id             = aws_apigatewayv2_api.this.id
  route_key          = each.key
  authorization_type = each.value.auth
  authorizer_id      = each.value.auth == "JWT" ? aws_apigatewayv2_authorizer.cognito.id : null
  target             = "integrations/${local.integration_ids[each.value.integration_key]}"
}

resource "aws_cloudwatch_log_group" "apigw" {
  name              = "/aws/apigateway/${var.project_name}-api"
  retention_in_days = 14
}

resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.this.id
  name        = "$default"
  auto_deploy = true

  default_route_settings {
    throttling_burst_limit = 50
    throttling_rate_limit  = 25
  }

  access_log_settings {
    destination_arn = aws_cloudwatch_log_group.apigw.arn
    format = jsonencode({
      requestId        = "$context.requestId"
      ip               = "$context.identity.sourceIp"
      routeKey         = "$context.routeKey"
      status           = "$context.status"
      latency          = "$context.responseLatency"
      authError        = "$context.authorizer.error"
      integrationError = "$context.integrationErrorMessage"
    })
  }
}
