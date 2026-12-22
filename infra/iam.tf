data "aws_iam_policy_document" "lambda_assume_role" {
  statement {
    sid     = "AllowLambdaAssumeRole"
    effect  = "Allow"
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

# -----------------------------------------------------------------------------
# vault-api Lambda execution role (least privilege, zero wildcards)
# -----------------------------------------------------------------------------
resource "aws_iam_role" "vault_api" {
  name               = "${var.project_name}-vault-api-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume_role.json
}

data "aws_iam_policy_document" "vault_api" {
  statement {
    sid    = "CloudWatchLogs"
    effect = "Allow"
    actions = [
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ]
    resources = [
      "${aws_cloudwatch_log_group.lambda["vault-api"].arn}:*",
    ]
  }

  statement {
    sid    = "DynamoDBAccess"
    effect = "Allow"
    actions = [
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem",
      "dynamodb:Query",
    ]
    resources = [
      aws_dynamodb_table.vault.arn,
      "${aws_dynamodb_table.vault.arn}/index/GSI1",
    ]
  }

  statement {
    sid    = "VaultBucketObjects"
    effect = "Allow"
    actions = [
      "s3:PutObject",
      "s3:GetObject",
      "s3:DeleteObject",
    ]
    resources = [
      "${aws_s3_bucket.vault.arn}/uploads/*",
    ]
  }
}

resource "aws_iam_role_policy" "vault_api" {
  name   = "${var.project_name}-vault-api-policy"
  role   = aws_iam_role.vault_api.id
  policy = data.aws_iam_policy_document.vault_api.json
}

# -----------------------------------------------------------------------------
# github-oauth Lambda execution role (least privilege, zero wildcards)
# -----------------------------------------------------------------------------
resource "aws_iam_role" "github_oauth" {
  name               = "${var.project_name}-github-oauth-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume_role.json
}

data "aws_iam_policy_document" "github_oauth" {
  statement {
    sid    = "CloudWatchLogs"
    effect = "Allow"
    actions = [
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ]
    resources = [
      "${aws_cloudwatch_log_group.lambda["github-oauth"].arn}:*",
    ]
  }

  statement {
    sid    = "DynamoDBStateAndCode"
    effect = "Allow"
    actions = [
      "dynamodb:PutItem",
      "dynamodb:DeleteItem",
    ]
    resources = [
      aws_dynamodb_table.vault.arn,
    ]
  }

  statement {
    sid    = "ReadGitHubOAuthParams"
    effect = "Allow"
    actions = [
      "ssm:GetParameter",
    ]
    resources = [
      aws_ssm_parameter.github_client_id.arn,
      aws_ssm_parameter.github_client_secret.arn,
    ]
  }

  statement {
    sid    = "CognitoBrokerAuth"
    effect = "Allow"
    actions = [
      "cognito-idp:AdminGetUser",
      "cognito-idp:AdminCreateUser",
      "cognito-idp:AdminSetUserPassword",
      "cognito-idp:AdminInitiateAuth",
    ]
    resources = [
      aws_cognito_user_pool.this.arn,
    ]
  }
}

resource "aws_iam_role_policy" "github_oauth" {
  name   = "${var.project_name}-github-oauth-policy"
  role   = aws_iam_role.github_oauth.id
  policy = data.aws_iam_policy_document.github_oauth.json
}

# -----------------------------------------------------------------------------
# frontend-serve Lambda execution role (when enable_cloudfront = false)
# -----------------------------------------------------------------------------
resource "aws_iam_role" "frontend_serve" {
  count = var.enable_cloudfront ? 0 : 1

  name               = "${var.project_name}-frontend-serve-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume_role.json
}

data "aws_iam_policy_document" "frontend_serve" {
  count = var.enable_cloudfront ? 0 : 1

  statement {
    sid    = "CloudWatchLogs"
    effect = "Allow"
    actions = [
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ]
    resources = [
      "${aws_cloudwatch_log_group.lambda["frontend-serve"].arn}:*",
    ]
  }

  statement {
    sid    = "ReadFrontendBucket"
    effect = "Allow"
    actions = [
      "s3:GetObject",
    ]
    resources = [
      "${aws_s3_bucket.frontend.arn}/*",
    ]
  }
}

resource "aws_iam_role_policy" "frontend_serve" {
  count = var.enable_cloudfront ? 0 : 1

  name   = "${var.project_name}-frontend-serve-policy"
  role   = aws_iam_role.frontend_serve[0].id
  policy = data.aws_iam_policy_document.frontend_serve[0].json
}
