# Architect — Infrastructure Plan & Security Map

- **Project:** Secure File Vault (`unoriginal-files`) · **Region:** `ap-south-1` · **AWS Profile:** `unoriginal-files`
- **Verified Baseline:** commit `7ecf976` (`hashicorp/aws ~> 6.0`, Terraform `>= 1.6`, `$0` hourly cost)
- **Companion Docs:** [architect-spec.md](architect-spec.md) · [architect-decisions.md](architect-decisions.md)

---

## 1. Infrastructure Topology

```mermaid
flowchart LR
  U["Browser"]
  subgraph Edge["CloudFront (Global Edge)"]
    CF["Distribution + OAC + Response Headers Policy (CSP, HSTS)"]
  end
  subgraph Region["ap-south-1 (Single Region, $0 Hourly Cost)"]
    FE[("S3 Frontend Bucket (Private, OAC)")]
    API["API Gateway HTTP API v2 ($default, 13 routes, JWT on /files*)"]
    L1["Lambda vault-api (nodejs24.x, arm64, 10s)"]
    L2["Lambda github-oauth (nodejs24.x, arm64, 15s)"]
    DDB[("DynamoDB unoriginal-files-vault (PK/SK, GSI1, TTL, PITR)")]
    VB[("S3 Vault Bucket (Private, CORS = frontend origin)")]
    COG["Cognito User Pool + Hosted UI + Optional Google IdP"]
    SSM["SSM Parameter Store (GitHub Client ID & Secret)"]
    ART[("S3 Artifacts Bucket (Versioned: unsigned/ + signed/)")]
    SIG["AWS Signer (unoriginal_files_lambda) + Code Signing (Enforce)"]
    CW["CloudWatch Logs (14d) + 6 Metric Alarms"]
    SNS["SNS Topic (unoriginal-files-security-alerts)"]
  end
  GH["GitHub OAuth"]

  U --> CF --> FE
  U -- "fetch + Bearer ID token" --> API
  API --> L1
  API --> L2
  L1 --> DDB
  L1 --> VB
  L2 --> DDB
  L2 --> COG
  L2 --> SSM
  L2 --> GH
  U -- "60s presigned PUT/GET" --> VB
  U -- "PKCE S256 login" --> COG
  ART --> SIG --> L1
  SIG --> L2
  L1 --> CW
  L2 --> CW
  API --> CW
  CW --> SNS
```

---

## 2. 3 Security Pillars Mapping

| Pillar | Implemented Controls | Live Files |
|---|---|---|
| **User-Side** | CloudFront `redirect-to-https`, HSTS (2y, subdomains, preload), strict single-line CSP (`connect-src` scoped to exact API GW, Cognito, and S3 vault hosts), `X-Frame-Options: DENY`, `nosniff`, `no-referrer`, `Permissions-Policy`, `COOP`; optional custom-domain `TLSv1.2_2021` + `check "custom_domain_pair"`; Cognito PKCE `S256` + optional Google IdP (`check "google_oauth_pair"`); GitHub OAuth `__Host-gh_state` cookie + 60s single-use `#github_code=`; immediate `history.replaceState` URL scrubbing; zero inline scripts/styles/`innerHTML`/`localStorage`; 60s hard-capped presigned URLs. | `infra/cloudfront.tf`, `infra/cognito.tf`, `frontend/*.html`, `frontend/js/*.js`, `backend/src/github-oauth.mjs`, `backend/src/lib/validation.mjs` |
| **Server-Side** | API GW Cognito JWT authorizer on all 6 `/files*` routes + backend `claims.sub` guard; 2 distinct Lambda IAM roles (`aws:SourceAccount` trust, zero `*` wildcards, zero `s3:HeadObject`, zero `AWSLambdaBasicExecutionRole`); 3 private S3 buckets (BPA 4×true, `BucketOwnerEnforced`, `AES256`, HTTPS-only Deny, frontend OAC + `AWS:SourceArn`, vault CORS locked to `local.frontend_url` + 8d expiry / 1d multipart abort); DynamoDB `PAY_PER_REQUEST` + `GSI1` + TTL `expiresAt` + PITR + SSE; SHA-256 hashing of share tokens and OAuth secrets; 6 CloudWatch alarms → SNS + 14d JSON access/Lambda logs; API throttling (50 burst / 25 RPS). | `infra/apigateway.tf`, `infra/iam.tf`, `infra/s3.tf`, `infra/dynamodb.tf`, `infra/monitoring.tf`, `infra/ssm.tf`, `backend/src/vault-api.mjs`, `backend/src/lib/repo.mjs` |
| **Package-Side** | Exactly 6 `@aws-sdk/*` packages exact-pinned to `3.1194.0` (`save-exact=true`, zero `devDependencies`, `npm audit` 0 vulnerabilities); dependency-free deterministic ZIP builder (`scripts/package.mjs`, forward-slash entries, fixed DOS timestamp); versioned artifacts S3 bucket → AWS Signer (`AWSLambda-SHA384-ECDSA`) → `aws_lambda_code_signing_config` (`untrusted_artifact_on_deployment = "Enforce"`) on both Lambdas. | `backend/package.json`, `backend/package-lock.json`, `backend/.npmrc`, `backend/scripts/package.mjs`, `infra/lambda.tf`, `infra/s3.tf` |

---

## 3. Request & Auth Flows

1. **Static Site:** Browser → CloudFront (HTTPS redirect + strict security headers) → private S3 frontend bucket via OAC. Generated `config.js` (`window.VAULT_CONFIG`, 10 keys) is served with `Cache-Control: no-cache`; `config.example.js` is excluded from upload.
2. **API & CORS:** Browser calls API Gateway directly (`$default` stage). `vault-api` handles `OPTIONS /{proxy+}` and sets exact `Access-Control-Allow-Origin: <FRONTEND_URL>` on every response (preventing a CloudFront ⇄ API Gateway Terraform cycle).
3. **File Upload:** `POST /files/upload-url` (JWT) → `PENDING` record + 60s presigned `PUT` straight to S3 vault (no `Authorization` header) → `POST /files/{fileId}/complete` (`HeadObject` size check → `ACTIVE`, 7d TTL; mismatch deletes S3 object).
4. **Download, Delete & Share:** Owner download returns 60s presigned `GET` with `Content-Disposition: attachment`. Delete removes S3 object + queries `GSI1` to delete file and all shares. Shares store only `SHARE#<sha256(token)>` with expiry capped at file expiry and atomic `downloadCount < maxDownloads` increments (`410 gone` when exhausted/expired).
5. **Authentication:**
   - **Email/Password & Optional Google:** Cognito Hosted UI with PKCE (`S256`) → `/callback.html?code&state` → `history.replaceState` → `/oauth2/token` → `sessionStorage` (`vault.session`).
   - **GitHub OAuth Broker:** `GET /auth/github/start` (`__Host-gh_state` cookie + hashed DDB state) → GitHub → `GET /auth/github/callback` (empty-state guard + `safeEqual` + atomic state delete + verified primary email + `custom:github_id` takeover guard + Cognito broker `ADMIN_USER_PASSWORD_AUTH` + 60s single-use code) → `/callback.html#github_code=<code>` → `POST /auth/github/exchange`. Tokens never appear in URLs; refresh tokens are never stored.

---

## 4. Terraform File Layout (`infra/`)

| File | Responsibility |
|---|---|
| `versions.tf` | Terraform `>= 1.6`, single `hashicorp/aws ~> 6.0` provider (`ap-south-1`, profile `unoriginal-files`, default tags), `aws_caller_identity`. |
| `variables.tf` | `region` (validated `== "ap-south-1"`), `aws_profile`, `project_name`, optional `cognito_domain_prefix`, `alert_email`, Google OAuth vars, custom domain/ACM vars, `backend_dist_dir`, `frontend_dir`. |
| `locals.tf` | Derived bucket names, `frontend_url`, `cognito_domain_url`, `vault_bucket_host`, `max_upload_bytes` (`104857600`), and exact 10-key `frontend_config`. |
| `s3.tf` | 3 private buckets (`frontend`, `vault`, `artifacts`) with BPA, `BucketOwnerEnforced`, `AES256`, HTTPS-only Deny, OAC policy, vault CORS + lifecycle, artifacts versioning. |
| `cloudfront.tf` | OAC, strict Response Headers Policy, `check "custom_domain_pair"` (Phase 4), distribution with custom-cert `TLSv1.2_2021` and default-cert fallback. |
| `cognito.tf` | User pool (`email`, 12-char strong policy, `custom:github_id`), Hosted UI domain, `check "google_oauth_pair"` (Phase 4), optional Google IdP, PKCE web client, GitHub broker client. |
| `dynamodb.tf` | `unoriginal-files-vault` (`PAY_PER_REQUEST`, `PK`/`SK`, `GSI1`, TTL `expiresAt`, PITR, SSE). |
| `ssm.tf` | `/unoriginal-files/github/client_id` (`String`) and `client_secret` (`SecureString`), placeholder `"CHANGE_ME"` with `lifecycle { ignore_changes = [value] }`. |
| `iam.tf` | `unoriginal-files-vault-api-role` and `unoriginal-files-github-oauth-role` with `aws:SourceAccount` trust and zero-wildcard least-privilege inline policies. |
| `lambda.tf` | Signer profile `unoriginal_files_lambda`, code signing config (`Enforce`), unsigned zip uploads (`depends_on` versioning), signing jobs, 14d log groups, both `nodejs24.x`/`arm64` Lambdas, API GW invoke permissions. |
| `apigateway.tf` | HTTP API v2 (no `cors_configuration`), 2 `AWS_PROXY` 2.0 integrations, Cognito JWT authorizer, exact 13 routes, `$default` stage (50/25 throttle, 14d JSON access logs). |
| `monitoring.tf` | SNS topic (no KMS key so alarms publish), optional email subscription, 6 CloudWatch alarms (`api-4xx-spike`, `api-5xx`, `vault-api-errors`, `github-oauth-errors`, `vault-api-throttles`, `github-oauth-throttles`). |
| `frontend_upload.tf` | Bulk upload of `frontend/**` excluding `["config.js", "config.example.js"]` (Phase 4) with MIME/cache-control map; generated `config.js` object. |
| `outputs.tf` | 12 outputs (`frontend_url`, `api_base_url`, `cloudfront_distribution_id`, `user_pool_id`, `user_pool_client_id`, `github_broker_client_id`, `cognito_domain_url`, `vault_bucket`, `table_name`, `sns_topic_arn`, `github_callback_url`, `frontend_config_json`). |
| `terraform.tfvars.example` | Placeholder variable template (no real secrets). |
| `README.md` | Operator deploy, SSM configuration, GitHub OAuth setup, invalidation, and cleanup runbook. |

---

## 5. Deploy & Cleanup Runbook

1. **Check AWS plan & service availability (new AWS experience):**
   ```powershell
   aws freetier get-account-plan-state --profile unoriginal-files --region ap-south-1
   ```
   Confirm AWS Signer is supported on the project's active plan (Free/Paid) before `apply`.
2. **Verify & package backend (must run before `terraform plan`/`apply`):**
   ```powershell
   npm ci --prefix backend
   npm audit --prefix backend --audit-level=moderate
   npm test --prefix backend
   npm run package --prefix backend
   node security-qa/verify-security.mjs
   ```
3. **Deploy infrastructure:**
   ```powershell
   terraform -chdir=infra init
   terraform -chdir=infra fmt -check -recursive
   terraform -chdir=infra validate
   terraform -chdir=infra apply
   ```
4. **Configure GitHub OAuth secrets in SSM & GitHub App:**
   - Set `/unoriginal-files/github/client_id` (`String`) and `/unoriginal-files/github/client_secret` (`SecureString`) via `aws ssm put-parameter --overwrite --profile unoriginal-files --region ap-south-1`.
   - Register Terraform output `github_callback_url` as the Authorization callback URL in your GitHub OAuth App.
5. **Invalidate CloudFront after frontend updates:**
   ```powershell
   aws cloudfront create-invalidation --distribution-id <CLOUDFRONT_DIST_ID> --paths "/*" --profile unoriginal-files
   ```
6. **Cleanup / Teardown:**
   - Empty the `vault` bucket (`aws s3 rm s3://<VAULT_BUCKET> --recursive --profile unoriginal-files --region ap-south-1`), and ensure any objects/versions remaining outside Terraform state in `artifacts` (versioned) or `frontend` are removed before running `terraform -chdir=infra destroy`.

> For the complete Architecture Decision Log (ADRs D1–D11), Phase 1–4 verification record, and remaining open items, see [architect-decisions.md](architect-decisions.md).
