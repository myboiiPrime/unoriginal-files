resource "aws_sns_topic" "security_alerts" {
  name = "${var.project_name}-security-alerts"
  # Intentionally no KMS key (not the AWS-managed default key) so CloudWatch Alarms can publish.
}

resource "aws_sns_topic_subscription" "email" {
  count = var.alert_email != "" ? 1 : 0

  topic_arn = aws_sns_topic.security_alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

resource "aws_cloudwatch_metric_alarm" "api_4xx_spike" {
  alarm_name          = "${var.project_name}-api-4xx-spike"
  alarm_description   = "Triggers when API Gateway 4xx responses reach 50 in 5 minutes."
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  metric_name         = "4xx"
  namespace           = "AWS/ApiGateway"
  period              = 300
  statistic           = "Sum"
  threshold           = 50
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.security_alerts.arn]

  dimensions = {
    ApiId = aws_apigatewayv2_api.this.id
    Stage = aws_apigatewayv2_stage.default.name
  }
}

resource "aws_cloudwatch_metric_alarm" "api_5xx" {
  alarm_name          = "${var.project_name}-api-5xx"
  alarm_description   = "Triggers when API Gateway 5xx responses reach 5 in 5 minutes."
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  metric_name         = "5xx"
  namespace           = "AWS/ApiGateway"
  period              = 300
  statistic           = "Sum"
  threshold           = 5
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.security_alerts.arn]

  dimensions = {
    ApiId = aws_apigatewayv2_api.this.id
    Stage = aws_apigatewayv2_stage.default.name
  }
}

resource "aws_cloudwatch_metric_alarm" "vault_api_errors" {
  alarm_name          = "${var.project_name}-vault-api-errors"
  alarm_description   = "Triggers on any vault-api Lambda error in 5 minutes."
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  metric_name         = "Errors"
  namespace           = "AWS/Lambda"
  period              = 300
  statistic           = "Sum"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.security_alerts.arn]

  dimensions = {
    FunctionName = aws_lambda_function.this["vault-api"].function_name
  }
}

resource "aws_cloudwatch_metric_alarm" "github_oauth_errors" {
  alarm_name          = "${var.project_name}-github-oauth-errors"
  alarm_description   = "Triggers on any github-oauth Lambda error in 5 minutes."
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  metric_name         = "Errors"
  namespace           = "AWS/Lambda"
  period              = 300
  statistic           = "Sum"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.security_alerts.arn]

  dimensions = {
    FunctionName = aws_lambda_function.this["github-oauth"].function_name
  }
}

resource "aws_cloudwatch_metric_alarm" "vault_api_throttles" {
  alarm_name          = "${var.project_name}-vault-api-throttles"
  alarm_description   = "Triggers on any vault-api Lambda throttle in 5 minutes."
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  metric_name         = "Throttles"
  namespace           = "AWS/Lambda"
  period              = 300
  statistic           = "Sum"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.security_alerts.arn]

  dimensions = {
    FunctionName = aws_lambda_function.this["vault-api"].function_name
  }
}

resource "aws_cloudwatch_metric_alarm" "github_oauth_throttles" {
  alarm_name          = "${var.project_name}-github-oauth-throttles"
  alarm_description   = "Triggers on any github-oauth Lambda throttle in 5 minutes."
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  metric_name         = "Throttles"
  namespace           = "AWS/Lambda"
  period              = 300
  statistic           = "Sum"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.security_alerts.arn]

  dimensions = {
    FunctionName = aws_lambda_function.this["github-oauth"].function_name
  }
}

resource "aws_cloudwatch_metric_alarm" "frontend_serve_errors" {
  count = var.enable_cloudfront ? 0 : 1

  alarm_name          = "${var.project_name}-frontend-serve-errors"
  alarm_description   = "Triggers on any frontend-serve Lambda error in 5 minutes."
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  metric_name         = "Errors"
  namespace           = "AWS/Lambda"
  period              = 300
  statistic           = "Sum"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.security_alerts.arn]

  dimensions = {
    FunctionName = aws_lambda_function.this["frontend-serve"].function_name
  }
}

resource "aws_cloudwatch_metric_alarm" "frontend_serve_throttles" {
  count = var.enable_cloudfront ? 0 : 1

  alarm_name          = "${var.project_name}-frontend-serve-throttles"
  alarm_description   = "Triggers on any frontend-serve Lambda throttle in 5 minutes."
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  metric_name         = "Throttles"
  namespace           = "AWS/Lambda"
  period              = 300
  statistic           = "Sum"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.security_alerts.arn]

  dimensions = {
    FunctionName = aws_lambda_function.this["frontend-serve"].function_name
  }
}
