resource "aws_signer_signing_profile" "lambda" {
  name        = "unoriginal_files_lambda"
  platform_id = "AWSLambda-SHA384-ECDSA"

  signature_validity_period {
    value = 5
    type  = "YEARS"
  }
}

resource "aws_lambda_code_signing_config" "this" {
  allowed_publishers {
    signing_profile_version_arns = [aws_signer_signing_profile.lambda.version_arn]
  }

  policies {
    untrusted_artifact_on_deployment = "Enforce"
  }
}

locals {
  lambda_functions = merge(
    {
      "vault-api" = {
        function_name = "${var.project_name}-vault-api"
        handler       = "src/vault-api.handler"
        role_arn      = aws_iam_role.vault_api.arn
        timeout       = 10
        env = {
          TABLE_NAME          = aws_dynamodb_table.vault.name
          VAULT_BUCKET        = aws_s3_bucket.vault.bucket
          FRONTEND_URL        = local.frontend_url
          PRESIGN_TTL_SECONDS = "60"
          MAX_UPLOAD_BYTES    = tostring(local.max_upload_bytes)
          FILE_TTL_DAYS       = "7"
          LOG_LEVEL           = "info"
        }
      }
      "github-oauth" = {
        function_name = "${var.project_name}-github-oauth"
        handler       = "src/github-oauth.handler"
        role_arn      = aws_iam_role.github_oauth.arn
        timeout       = 15
        env = {
          TABLE_NAME                 = aws_dynamodb_table.vault.name
          FRONTEND_URL               = local.frontend_url
          API_BASE_URL               = aws_apigatewayv2_api.this.api_endpoint
          USER_POOL_ID               = aws_cognito_user_pool.this.id
          GITHUB_BROKER_CLIENT_ID    = aws_cognito_user_pool_client.github_broker.id
          GITHUB_CLIENT_ID_PARAM     = aws_ssm_parameter.github_client_id.name
          GITHUB_CLIENT_SECRET_PARAM = aws_ssm_parameter.github_client_secret.name
          LOG_LEVEL                  = "info"
        }
      }
    },
    var.enable_cloudfront ? {} : {
      "frontend-serve" = {
        function_name = "${var.project_name}-frontend-serve"
        handler       = "src/frontend-serve.handler"
        role_arn      = one(aws_iam_role.frontend_serve[*].arn)
        timeout       = 10
        env = {
          FRONTEND_BUCKET    = aws_s3_bucket.frontend.bucket
          API_BASE_URL       = aws_apigatewayv2_api.this.api_endpoint
          COGNITO_DOMAIN_URL = local.cognito_domain_url
          VAULT_BUCKET_HOST  = local.vault_bucket_host
          LOG_LEVEL          = "info"
        }
      }
    }
  )
}

resource "aws_s3_object" "lambda_unsigned" {
  for_each = local.lambda_functions

  bucket = aws_s3_bucket.artifacts.bucket
  key    = "unsigned/${each.key}.zip"
  source = "${var.backend_dist_dir}/${each.key}.zip"
  etag   = filemd5("${var.backend_dist_dir}/${each.key}.zip")

  depends_on = [aws_s3_bucket_versioning.artifacts]
}

resource "aws_signer_signing_job" "lambda" {
  for_each = local.lambda_functions

  profile_name = aws_signer_signing_profile.lambda.name

  source {
    s3 {
      bucket  = aws_s3_bucket.artifacts.bucket
      key     = aws_s3_object.lambda_unsigned[each.key].key
      version = aws_s3_object.lambda_unsigned[each.key].version_id
    }
  }

  destination {
    s3 {
      bucket = aws_s3_bucket.artifacts.bucket
      prefix = "signed/"
    }
  }

  ignore_signing_job_failure = false
}

resource "aws_cloudwatch_log_group" "lambda" {
  for_each = local.lambda_functions

  name              = "/aws/lambda/${each.value.function_name}"
  retention_in_days = 14
}

resource "aws_lambda_function" "this" {
  for_each = local.lambda_functions

  function_name           = each.value.function_name
  role                    = each.value.role_arn
  handler                 = each.value.handler
  runtime                 = "nodejs24.x"
  architectures           = ["arm64"]
  memory_size             = 256
  timeout                 = each.value.timeout
  code_signing_config_arn = aws_lambda_code_signing_config.this.arn

  s3_bucket = aws_signer_signing_job.lambda[each.key].signed_object[0].s3[0].bucket
  s3_key    = aws_signer_signing_job.lambda[each.key].signed_object[0].s3[0].key

  environment {
    variables = each.value.env
  }

  depends_on = [aws_cloudwatch_log_group.lambda]
}

resource "aws_lambda_permission" "apigw" {
  for_each = local.lambda_functions

  statement_id  = "AllowAPIGatewayInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.this[each.key].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.this.execution_arn}/*/*"
}
