variable "region" {
  description = "AWS Region for all Regional resources (locked to ap-south-1)."
  type        = string
  default     = "ap-south-1"

  validation {
    condition     = var.region == "ap-south-1"
    error_message = "All Regional resources must be deployed in ap-south-1."
  }
}

variable "aws_profile" {
  description = "AWS CLI named profile to use."
  type        = string
  default     = "unoriginal-files"
}

variable "project_name" {
  description = "Project prefix for resource names."
  type        = string
  default     = "unoriginal-files"
}

variable "cognito_domain_prefix" {
  description = "Optional Cognito Hosted UI domain prefix. Defaults to <project_name>-<account_id>."
  type        = string
  default     = ""
}

variable "alert_email" {
  description = "Optional email address to subscribe to the security alerts SNS topic."
  type        = string
  default     = ""
}

variable "google_client_id" {
  description = "Optional Google OAuth client ID. Leave empty to disable Google Sign-In."
  type        = string
  default     = ""
}

variable "google_client_secret" {
  description = "Optional Google OAuth client secret."
  type        = string
  default     = ""
  sensitive   = true
}

variable "custom_domain_name" {
  description = "Optional custom domain name for CloudFront (requires acm_certificate_arn)."
  type        = string
  default     = ""
}

variable "acm_certificate_arn" {
  description = "Optional pre-existing ACM certificate ARN for CloudFront custom domain."
  type        = string
  default     = ""
}

variable "backend_dist_dir" {
  description = "Path to directory containing packaged Lambda zip artifacts."
  type        = string
  default     = "../backend/dist"
}

variable "frontend_dir" {
  description = "Path to directory containing static frontend assets."
  type        = string
  default     = "../frontend"
}

variable "enable_cloudfront" {
  description = "When true (default), serve the frontend via CloudFront + OAC. When false, serve the frontend directly via API Gateway HTTP API + frontend-serve Lambda in ap-south-1."
  type        = bool
  default     = true
}
