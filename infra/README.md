# Infrastructure — Secure File Vault (`unoriginal-files`)

Terraform configuration for deploying the Secure File Vault in **`ap-south-1`** using profile **`unoriginal-files`** with zero hourly cost (serverless + CloudFront + S3 + DynamoDB on-demand).

## Notes

- **CloudFront TLS:** The default CloudFront certificate (`*.cloudfront.net`) ignores `minimum_protocol_version` and allows older TLS versions. To enforce **`TLSv1.2_2021`**, provide both `custom_domain_name` and a pre-existing `acm_certificate_arn`.
- **Single-Region rule:** Only `ap-south-1` is used for Regional resources. No `us-east-1` provider alias is configured.
- **No CloudFront ⇄ API Gateway cycle:** API Gateway intentionally omits `cors_configuration`; the `vault-api` Lambda answers CORS preflight (`OPTIONS /{proxy+}`) and sets exact `Access-Control-Allow-Origin` headers using `FRONTEND_URL`.

## Deploy Runbook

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
   Empty the vault S3 bucket (and frontend/artifacts buckets if non-empty) before destroying the stack:
   ```powershell
   aws s3 rm "s3://<VAULT_BUCKET>" --recursive --profile unoriginal-files --region ap-south-1
   terraform destroy
   ```
