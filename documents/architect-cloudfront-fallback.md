# Architect — CloudFront-Free HTTPS Fallback Spec (`enable_cloudfront = false`)

- **Author:** `architect-2` (`Gemini Neon (High)`)
- **Reason:** AWS Support verification hold on `cloudfront:CreateDistribution` (RequestID `bec80756-8824-48ab-9f67-921b1ec29be5`, >12h with no response).
- **Goal:** Deploy the full Secure File Vault live in **`ap-south-1`** today at **`$0` hourly cost**, preserving **all 3 Security Pillars** (HTTPS + strict security headers, private S3 frontend, least-privilege IAM, AWS Signer `Enforce`) while keeping CloudFront cleanly toggleable (`enable_cloudfront = true`) once AWS Support unlocks it.

---

## 1. Architecture Overview (When `enable_cloudfront = false`)

```mermaid
flowchart LR
  U["Browser"]
  subgraph Region["ap-south-1 (Single Region, $0 Hourly Cost)"]
    API["API Gateway HTTP API v2 (HTTPS TLS 1.2+, $default)"]
    L0["Lambda frontend-serve (nodejs24.x, arm64, Signed)"]
    L1["Lambda vault-api (nodejs24.x, arm64, Signed)"]
    L2["Lambda github-oauth (nodejs24.x, arm64, Signed)"]
    FE[("S3 Frontend Bucket (Private, BPA 4x true, HTTPS-only)")]
    DDB[("DynamoDB unoriginal-files-vault")]
    VB[("S3 Vault Bucket (Private, CORS = API origin)")]
    COG["Cognito User Pool + Hosted UI"]
    SSM["SSM GitHub Client ID & Secret"]
  end
  GH["GitHub OAuth"]

  U -- "GET / , /callback.html , /share.html , /js/* , /css/* , /config.js" --> API
  API --> L0 --> FE
  U -- "API calls + Bearer ID token" --> API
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
```

**Why this preserves all 3 Security Pillars:**
- **User-Side:** API Gateway HTTP API v2 enforces **HTTPS (TLS 1.2+)** natively (stronger than CloudFront's default `*.cloudfront.net` cert). `frontend-serve` attaches the **exact same 7 security headers** (`Strict-Transport-Security`, single-line strict `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, `Cross-Origin-Opener-Policy: same-origin`). Zero frontend code changes needed.
- **Server-Side:** The S3 frontend bucket stays **100% private** (BPA 4×true, `BucketOwnerEnforced`, `AES256`, HTTPS-only Deny). `frontend-serve` runs under its own dedicated IAM role with **only** `s3:GetObject` on `${frontend_bucket}/*` and `logs:CreateLogStream`/`PutLogEvents` on its own log group (zero `*` wildcards; zero access to vault bucket, DynamoDB, Cognito, or SSM). Route dispatch uses a **strict 13-path allowlist** (zero path traversal).
- **Package-Side:** `frontend-serve` uses the exact same pinned `@aws-sdk/*` (`3.1194.0`), deterministic ZIP packaging (`frontend-serve.zip`), and AWS Signer (`unoriginal_files_lambda`, `Enforce`).
- **Zero Terraform Cycles & Toggleable:** `local.frontend_url` resolves to `aws_apigatewayv2_api.this.api_endpoint` when `enable_cloudfront = false`, and switches back to CloudFront when `enable_cloudfront = true`.

---

## 2. Disjoint File Ownership & Binding Contracts

| Owner | Files to Create / Edit | Must NOT Touch |
|---|---|---|
| `implementer-1` | `infra/variables.tf`, `infra/locals.tf`, `infra/cloudfront.tf`, `infra/s3.tf`, `infra/iam.tf`, `infra/lambda.tf`, `infra/apigateway.tf`, `infra/monitoring.tf`, `infra/outputs.tf`, `infra/terraform.tfvars.example`, `infra/README.md` | `backend/**`, `frontend/**`, `backend/test/**`, `security-qa/**`, `documents/**` |
| `implementer-2` | `backend/src/frontend-serve.mjs` (new), `backend/src/lib/config.mjs`, `backend/scripts/package.mjs`, `backend/README.md` | `backend/test/**`, `infra/**`, `frontend/**`, `security-qa/**`, `documents/**` |
| `implementer-3` | *(No changes required — `frontend/**` already uses relative root paths and `window.VAULT_CONFIG`)* | — |
| `qa-tester` | `backend/test/frontend-serve.test.mjs` (new), `security-qa/verify-security.mjs` | All production code & `documents/**` |
| `reviewer` | Read-only diff review | Everything |

---

## 3. Exact Specifications for Implementers (`Gemini Helium (Medium)`)

### 3.1 `implementer-2` — Backend (`backend/`)

1. **`backend/src/lib/config.mjs`:** Add `loadFrontendServeConfig(env = process.env)`:
   - Required env vars (throw if missing): `FRONTEND_BUCKET`, `API_BASE_URL`, `COGNITO_DOMAIN_URL`, `VAULT_BUCKET_HOST`.
   - Optional: `LOG_LEVEL` (default `"info"`).
   - Strip trailing slashes from `API_BASE_URL`, `COGNITO_DOMAIN_URL`, `VAULT_BUCKET_HOST`.
   - Return `Object.freeze({ frontendBucket, apiBaseUrl, cognitoDomainUrl, vaultBucketHost, logLevel })`.

2. **`backend/src/frontend-serve.mjs` (new):**
   - Export `createFrontendServeHandler(deps)` (`deps: { config, s3 }`) and lazy `handler` (must NOT read env vars or create AWS clients at import time!).
   - Define an exact, frozen `ALLOWED_ASSETS` map (13 paths — zero dynamic path concatenation):
     - `"/"` → `{ key: "index.html", contentType: "text/html; charset=utf-8", cacheControl: "no-cache" }`
     - `"/index.html"` → `{ key: "index.html", contentType: "text/html; charset=utf-8", cacheControl: "no-cache" }`
     - `"/callback.html"` → `{ key: "callback.html", contentType: "text/html; charset=utf-8", cacheControl: "no-cache" }`
     - `"/share.html"` → `{ key: "share.html", contentType: "text/html; charset=utf-8", cacheControl: "no-cache" }`
     - `"/config.js"` → `{ key: "config.js", contentType: "text/javascript; charset=utf-8", cacheControl: "no-cache" }`
     - `"/favicon.svg"` → `{ key: "favicon.svg", contentType: "image/svg+xml", cacheControl: "public, max-age=300" }`
     - `"/css/app.css"` → `{ key: "css/app.css", contentType: "text/css; charset=utf-8", cacheControl: "public, max-age=300" }`
     - `"/js/api.js"` → `{ key: "js/api.js", contentType: "text/javascript; charset=utf-8", cacheControl: "public, max-age=300" }`
     - `"/js/app.js"` → `{ key: "js/app.js", contentType: "text/javascript; charset=utf-8", cacheControl: "public, max-age=300" }`
     - `"/js/auth.js"` → `{ key: "js/auth.js", contentType: "text/javascript; charset=utf-8", cacheControl: "public, max-age=300" }`
     - `"/js/callback.js"` → `{ key: "js/callback.js", contentType: "text/javascript; charset=utf-8", cacheControl: "public, max-age=300" }`
     - `"/js/dom.js"` → `{ key: "js/dom.js", contentType: "text/javascript; charset=utf-8", cacheControl: "public, max-age=300" }`
     - `"/js/share.js"` → `{ key: "js/share.js", contentType: "text/javascript; charset=utf-8", cacheControl: "public, max-age=300" }`
   - Security headers on **every** response (200, 404, 500):
     ```js
     const csp = `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' ${config.apiBaseUrl} ${config.cognitoDomainUrl} ${config.vaultBucketHost}; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; upgrade-insecure-requests`;
     const securityHeaders = {
       "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
       "Content-Security-Policy": csp,
       "X-Content-Type-Options": "nosniff",
       "X-Frame-Options": "DENY",
       "Referrer-Policy": "no-referrer",
       "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
       "Cross-Origin-Opener-Policy": "same-origin",
     };
     ```
   - Read `const rawPath = event?.rawPath || "/";`. If `!ALLOWED_ASSETS.has(rawPath)` → return `404` (`Content-Type: text/plain; charset=utf-8`, `Cache-Control: no-store`, body `"Not Found"`, plus `securityHeaders`) **without** calling S3.
   - Otherwise call `s3.send(new GetObjectCommand({ Bucket: config.frontendBucket, Key: asset.key }))`, read UTF-8 text via `await res.Body.transformToString("utf-8")`, and return `200` with `Content-Type: asset.contentType`, `Cache-Control: asset.cacheControl`, and `securityHeaders`.
   - Catch errors: `NoSuchKey`/`NotFound`/404 → `404` `"Not Found"`; anything else → `log("error", "frontend_serve_error", { errorName: err?.name ?? "Error" })` and return `500` `"Internal Server Error"` (with `securityHeaders` + `Cache-Control: no-store`).

3. **`backend/scripts/package.mjs`:**
   - Also write `dist/frontend-serve.zip` with the exact same deterministic ZIP bytes as `vault-api.zip` and `github-oauth.zip`, printing its size + SHA-256.

4. **`backend/README.md`:** Mention `src/frontend-serve.mjs` and `dist/frontend-serve.zip`.

---

### 3.2 `implementer-1` — Terraform (`infra/`)

1. **`infra/variables.tf`:** Add:
   ```hcl
   variable "enable_cloudfront" {
     description = "When true, serve the frontend via CloudFront + OAC. When false, serve the frontend directly via API Gateway HTTP API + frontend-serve Lambda in ap-south-1."
     type        = bool
     default     = false
   }
   ```
2. **`infra/locals.tf`:**
   - `use_custom_domain = var.enable_cloudfront && var.custom_domain_name != "" && var.acm_certificate_arn != ""`
   - `frontend_url = var.enable_cloudfront ? (local.use_custom_domain ? "https://${var.custom_domain_name}" : "https://${one(aws_cloudfront_distribution.this[*].domain_name)}") : aws_apigatewayv2_api.this.api_endpoint`
3. **`infra/cloudfront.tf`:**
   - Add `count = var.enable_cloudfront ? 1 : 0` to `aws_cloudfront_origin_access_control.frontend`, `aws_cloudfront_response_headers_policy.security_headers`, and `aws_cloudfront_distribution.this`.
   - Update internal references inside `aws_cloudfront_distribution.this` to `aws_cloudfront_origin_access_control.frontend[0].id` and `aws_cloudfront_response_headers_policy.security_headers[0].id`.
4. **`infra/s3.tf`:**
   - In `data.aws_iam_policy_document.frontend_bucket`, keep `DenyInsecureTransport` always, and wrap `AllowCloudFrontServicePrincipalReadOnly` in `dynamic "statement" { for_each = var.enable_cloudfront ? [1] : [] ... }` referencing `one(aws_cloudfront_distribution.this[*].arn)`.
5. **`infra/iam.tf`:**
   - Add conditional (`count = var.enable_cloudfront ? 0 : 1`) `aws_iam_role.frontend_serve` (`name = "${var.project_name}-frontend-serve-role"`, same `lambda_assume_role` trust policy), `data.aws_iam_policy_document.frontend_serve`, and `aws_iam_role_policy.frontend_serve`:
     - `CloudWatchLogs`: `logs:CreateLogStream`, `logs:PutLogEvents` on `["${aws_cloudwatch_log_group.lambda["frontend-serve"].arn}:*"]`
     - `ReadFrontendBucket`: `s3:GetObject` on `["${aws_s3_bucket.frontend.arn}/*"]`
     - Zero `*` wildcards; zero access to vault bucket, DynamoDB, Cognito, or SSM.
6. **`infra/lambda.tf`:**
   - Conditionally merge `"frontend-serve"` into `local.lambda_functions` when `!var.enable_cloudfront` (use `one(aws_iam_role.frontend_serve[*].arn)` so Terraform never hits an out-of-bounds index when `enable_cloudfront = true`):
     ```hcl
     lambda_functions = merge(
       {
         "vault-api" = { ... }
         "github-oauth" = { ... }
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
     ```
7. **`infra/apigateway.tf`:**
   - Add `aws_apigatewayv2_integration.frontend_serve` (`count = var.enable_cloudfront ? 0 : 1`, `AWS_PROXY`, `POST`, `payload_format_version = "2.0"`, `integration_uri = aws_lambda_function.this["frontend-serve"].invoke_arn`).
   - Conditionally merge `"GET /"` and `"GET /{proxy+}"` (`integration_key = "frontend-serve"`, `auth = "NONE"`) into `local.api_routes` when `!var.enable_cloudfront`.
   - Build a `local.integration_ids` map merging `"vault-api"`, `"github-oauth"`, and (when `!var.enable_cloudfront`) `"frontend-serve" = one(aws_apigatewayv2_integration.frontend_serve[*].id)`, then set `target = "integrations/${local.integration_ids[each.value.integration_key]}"`.
8. **`infra/monitoring.tf`:**
   - Add conditional (`count = var.enable_cloudfront ? 0 : 1`) `frontend_serve_errors` (`Errors >= 1`) and `frontend_serve_throttles` (`Throttles >= 1`) CloudWatch alarms routed to `aws_sns_topic.security_alerts.arn` (8 alarms total ≤ 10 free tier).
9. **`infra/outputs.tf`:**
   - Update `cloudfront_distribution_id` to `var.enable_cloudfront ? one(aws_cloudfront_distribution.this[*].id) : ""`.
10. **`infra/terraform.tfvars.example` & `infra/README.md`:** Document `enable_cloudfront = false` default (API Gateway HTTPS frontend fallback) and how to flip `enable_cloudfront = true` once CloudFront verification completes.

---

## 4. Verification & Exit Criteria

- `npm test --prefix backend` → 100% pass (including new `frontend-serve.test.mjs`).
- `npm run package --prefix backend` → 3 identical deterministic ZIPs (`vault-api.zip`, `github-oauth.zip`, `frontend-serve.zip`), zero backslashes.
- `node security-qa/verify-security.mjs` → 100% pass across all 3 Security Pillars & `AGENTS.md`.
- `terraform -chdir=infra fmt -check -recursive && terraform -chdir=infra validate && terraform -chdir=infra plan` → 0 errors, 0 cycles, 0 CloudFront resources created when `enable_cloudfront = false`, all resources in `ap-south-1`, `$0` hourly cost.
- `reviewer` → **APPROVED** (0 blockers).
