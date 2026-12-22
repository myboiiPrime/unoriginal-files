# Infrastructure — Secure File Vault (`unoriginal-files`)

Terraform configuration for deploying the Secure File Vault in **`ap-south-1`** using profile **`unoriginal-files`** with zero hourly cost (serverless + CloudFront + S3 + DynamoDB on-demand).

## Notes

- **Frontend Delivery Toggle (`enable_cloudfront`):** Defaults to `false` (CloudFront-free HTTPS fallback serving static assets from the private S3 frontend bucket via API Gateway HTTP API v2 TLS 1.2+ and the signed `frontend-serve` Lambda with identical strict security headers). Once AWS Support unlocks CloudFront, set `enable_cloudfront = true` in `terraform.tfvars` and re-apply to switch back to CloudFront + OAC.
- **CloudFront TLS:** When `enable_cloudfront = true`, the default CloudFront certificate (`*.cloudfront.net`) ignores `minimum_protocol_version` and allows older TLS versions. To enforce **`TLSv1.2_2021`**, provide both `custom_domain_name` and a pre-existing `acm_certificate_arn`.
- **Single-Region rule:** Only `ap-south-1` is used for Regional resources. No `us-east-1` provider alias is configured.
- **No CloudFront ⇄ API Gateway cycle:** API Gateway intentionally omits `cors_configuration`; the `vault-api` Lambda answers CORS preflight (`OPTIONS /{proxy+}`) and sets exact `Access-Control-Allow-Origin` headers using `FRONTEND_URL`.

## Deploy Runbook

0. **AWS Plan Preflight (confirm AWS Signer availability):**
   Check whether the active AWS project plan supports AWS Signer before applying:
   ```powershell
   aws freetier get-account-plan-state --profile unoriginal-files --region ap-south-1
   ```
   If Signer is unavailable on your current plan, check the supported services list for your plan type (`FREE` vs. `PAID`) or activate advanced features before running `terraform apply`.

1. **Install, audit, and package the backend** (zips must exist before `terraform plan`):
   ```powershell
   cd backend
   npm ci
   npm audit --audit-level=moderate
   npm run package
   ```

2. **Initialize, validate, and apply Terraform:**
   ```powershell
   cd ..\infra
   terraform init
   terraform fmt -check
   terraform validate
   terraform apply
   ```

3. **Set real GitHub OAuth credentials in SSM Parameter Store:**
   ```powershell
   aws ssm put-parameter --name "/unoriginal-files/github/client_id" --value "<GITHUB_CLIENT_ID>" --type String --overwrite --profile unoriginal-files --region ap-south-1
   aws ssm put-parameter --name "/unoriginal-files/github/client_secret" --value "<GITHUB_CLIENT_SECRET>" --type SecureString --overwrite --profile unoriginal-files --region ap-south-1
   ```
   (Terraform uses `lifecycle { ignore_changes = [value] }`, so future applies will not overwrite these values.)

4. **Register the GitHub OAuth App callback URL:**
   Use the Terraform output `github_callback_url` (`https://<api-id>.execute-api.ap-south-1.amazonaws.com/auth/github/callback`) as the Authorization callback URL in your GitHub OAuth App settings.

5. **Invalidate CloudFront cache after frontend updates:**
   ```powershell
   aws cloudfront create-invalidation --distribution-id <CLOUDFRONT_DISTRIBUTION_ID> --paths "/*" --profile unoriginal-files
   ```

6. **Cleanup:**
   Empty all 3 S3 buckets (`vault`, `frontend`, and the **versioned** `artifacts` bucket) if any objects remain outside Terraform state before running `terraform destroy`:
   ```powershell
   aws s3 rm "s3://<VAULT_BUCKET>" --recursive --profile unoriginal-files --region ap-south-1
   aws s3 rm "s3://<FRONTEND_BUCKET>" --recursive --profile unoriginal-files --region ap-south-1
   aws s3 rm "s3://<ARTIFACTS_BUCKET>" --recursive --profile unoriginal-files --region ap-south-1
   # For the versioned artifacts bucket, also delete any remaining object versions and delete markers (BOM-free JSON, guarding empty results):
   $versions = (aws s3api list-object-versions --bucket "<ARTIFACTS_BUCKET>" --profile unoriginal-files --region ap-south-1 --output json --query "{Objects: Versions[].{Key:Key,VersionId:VersionId}}") -join "`n"
   if ($versions -and ($versions | ConvertFrom-Json).Objects) {
     [System.IO.File]::WriteAllText("$PWD\versions.json", $versions, (New-Object System.Text.UTF8Encoding $false))
     aws s3api delete-objects --bucket "<ARTIFACTS_BUCKET>" --delete file://versions.json --profile unoriginal-files --region ap-south-1
   }
   $markers = (aws s3api list-object-versions --bucket "<ARTIFACTS_BUCKET>" --profile unoriginal-files --region ap-south-1 --output json --query "{Objects: DeleteMarkers[].{Key:Key,VersionId:VersionId}}") -join "`n"
   if ($markers -and ($markers | ConvertFrom-Json).Objects) {
     [System.IO.File]::WriteAllText("$PWD\markers.json", $markers, (New-Object System.Text.UTF8Encoding $false))
     aws s3api delete-objects --bucket "<ARTIFACTS_BUCKET>" --delete file://markers.json --profile unoriginal-files --region ap-south-1
   }
   Remove-Item versions.json, markers.json -ErrorAction SilentlyContinue
   terraform destroy
   ```
