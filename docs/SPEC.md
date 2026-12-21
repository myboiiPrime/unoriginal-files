# Secure File Vault — Implementation Spec (v1)

Author: architect. Audience: `implementer-1/2/3` (Gemini Helium), `qa-tester`, `reviewer` (Gemini Neon).
Read **all** of sections 0–3 before writing code, then your own section. Contracts in section 2 are **binding**: do not rename anything. If a contract seems wrong, post on the board to `@architect` instead of improvising.

---

## 0. Global rules (everyone)

- Region **`ap-south-1`** only. AWS profile **`unoriginal-files`**. `$0` hourly cost: **NO** EC2, RDS, NAT Gateway, ALB/NLB, VPC/VPC endpoints, Lambda@Edge, CloudFront Functions, StackSets, cross-Region replication, multi-Region KMS keys, Route 53 latency/geo/failover.
- Only these services: CloudFront, S3, Cognito, API Gateway HTTP API (v2), Lambda, DynamoDB, SSM Parameter Store (Standard), IAM, AWS Signer, CloudWatch (Logs + Alarms), SNS.
- Never edit files outside your owned paths (section 1). Never write test files (qa-tester owns them).
- Never log secrets: no `Authorization` headers, tokens, presigned URLs, OAuth codes, client secrets, or share tokens in logs.
- Node 24 ESM everywhere in backend (`.mjs`, `"type": "module"`). Browser JS is plain ES modules, no build step, no frameworks, no CDNs.

### Architecture (no Terraform cycles)

```
Browser ──HTTPS──> CloudFront (OAC) ──> S3 frontend bucket (private)
   │  fetch (CORS, Bearer ID token)
   ├──────────────> API Gateway HTTP API ($default stage) ──> Lambda vault-api ──> DynamoDB, S3 vault
   │                                                     └──> Lambda github-oauth ──> DynamoDB, Cognito, SSM, GitHub
   ├── PUT/GET presigned URL (60 s) ──> S3 vault bucket (private, CORS = frontend origin only)
   └── Hosted UI / oauth2/token (PKCE) ──> Cognito domain
```

**Cycle-breaking decision (binding):** API Gateway has **no** `cors_configuration`. CORS (including preflight via route `OPTIONS /{proxy+}`) is answered by the `vault-api` Lambda using env `FRONTEND_URL`. Therefore:
- `aws_apigatewayv2_api` depends on nothing from CloudFront → CloudFront response-headers CSP can reference the exact API endpoint.
- Lambda env `FRONTEND_URL`, Cognito client callback URLs, S3 vault CORS, and the generated `config.js` all depend on CloudFront — none of them are referenced by CloudFront. ✅ No cycle.
- The API is **not** a CloudFront origin. Do not add one.

---

## 1. File ownership map (disjoint)

| Owner | Owns (create/edit) | Must NOT touch |
|---|---|---|
| `implementer-1` | `infra/**` | `backend/**`, `frontend/**`, `tests/**`, `security-qa/**`, `docs/**` |
| `implementer-2` | `backend/package.json`, `backend/package-lock.json`, `backend/.npmrc`, `backend/.gitignore`, `backend/src/**`, `backend/scripts/**`, `backend/README.md` | `backend/test/**` (qa-tester), `infra/**`, `frontend/**` |
| `implementer-3` | `frontend/**` | `infra/**`, `backend/**` |
| `qa-tester` (Phase 3) | `backend/test/**`, `tests/**`, `security-qa/**` | all production code |
| `reviewer` | read-only | everything |
| `architect` | `docs/SPEC.md` | everything else |

Root `.gitignore` (if needed) → `implementer-1` adds `infra/.terraform/`, `*.tfstate*`, `*.tfvars` (keep `*.tfvars.example`), `backend/dist/`, `backend/node_modules/`.

---

## 2. Shared contracts (BINDING)

### 2.1 Names

| Thing | Exact value |
|---|---|
| `project_name` | `unoriginal-files` |
| DynamoDB table | `unoriginal-files-vault` |
| Frontend bucket | `unoriginal-files-frontend-${account_id}` |
| Vault bucket | `unoriginal-files-vault-${account_id}` |
| Artifacts bucket | `unoriginal-files-artifacts-${account_id}` |
| Lambda names | `unoriginal-files-vault-api`, `unoriginal-files-github-oauth` |
| Handler strings | `src/vault-api.handler`, `src/github-oauth.handler` |
| Zip paths (relative to repo root) | `backend/dist/vault-api.zip`, `backend/dist/github-oauth.zip` |
| Signer profile name | `unoriginal_files_lambda` (**underscores only** — hyphens are invalid) |
| SSM params | `/unoriginal-files/github/client_id` (String), `/unoriginal-files/github/client_secret` (SecureString) |
| SNS topic | `unoriginal-files-security-alerts` |
| Cognito domain prefix | `unoriginal-files-${account_id}` (overridable via var) |
| S3 object key prefix | `uploads/${sub}/${fileId}` |

### 2.2 HTTP API routes (payload format **2.0**, stage `$default`, auto_deploy)

Lambda dispatch is by **`event.routeKey`** (exact string match on the left column).

| routeKey | Lambda | Auth |
|---|---|---|
| `GET /health` | vault-api | NONE |
| `OPTIONS /{proxy+}` | vault-api | NONE (CORS preflight → 204) |
| `POST /files/upload-url` | vault-api | **JWT** |
| `POST /files/{fileId}/complete` | vault-api | **JWT** |
| `GET /files` | vault-api | **JWT** |
| `GET /files/{fileId}/download-url` | vault-api | **JWT** |
| `DELETE /files/{fileId}` | vault-api | **JWT** |
| `POST /files/{fileId}/share` | vault-api | **JWT** |
| `GET /shares/{shareToken}` | vault-api | NONE |
| `POST /shares/{shareToken}/download` | vault-api | NONE |
| `GET /auth/github/start` | github-oauth | NONE |
| `GET /auth/github/callback` | github-oauth | NONE |
| `POST /auth/github/exchange` | github-oauth | NONE |

JWT authorizer: `identity_sources = ["$request.header.Authorization"]`, issuer `https://cognito-idp.ap-south-1.amazonaws.com/${user_pool_id}`, audience `[web_client_id, github_broker_client_id]`. Frontend sends the **ID token**: `Authorization: Bearer <idToken>`.

**JWT claim extraction (backend):** `const claims = event.requestContext?.authorizer?.jwt?.claims ?? {}`; owner = `claims.sub` (string). `email = claims.email`. If `sub` missing on a JWT route → `401 unauthorized` (defense in depth).

#### Common response rules (all Lambda responses)
Headers on **every** response (incl. errors, 204, 302 excluded from CORS only where noted):
```
Content-Type: application/json; charset=utf-8     (omit on 204/302)
Cache-Control: no-store
X-Content-Type-Options: nosniff
Access-Control-Allow-Origin: <FRONTEND_URL>        (exact, never "*")
Vary: Origin
```
Preflight (`OPTIONS /{proxy+}`) → `204` plus:
```
Access-Control-Allow-Methods: GET,POST,DELETE,OPTIONS
Access-Control-Allow-Headers: authorization,content-type
Access-Control-Max-Age: 600
```
Error body (always): `{ "error": "<code>", "message": "<short human text>" }`

| Status | `error` code(s) |
|---|---|
| 400 | `bad_request`, `invalid_code` |
| 401 | `unauthorized` |
| 404 | `not_found` |
| 409 | `not_uploaded`, `size_mismatch` |
| 410 | `gone` |
| 413 | `payload_too_large` (raw body > 8192 bytes; remember `event.isBase64Encoded`) |
| 500 | `internal_error` (never leak stack/AWS messages) |

Validation rules:
- `fileId`: `/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/` (from `crypto.randomUUID()`), else 400.
- `shareToken` / OAuth `code`: `/^[A-Za-z0-9_-]{43}$/` (32 random bytes, base64url, no padding), else 400 `bad_request` (exchange route: 400 `invalid_code`).
- `fileName`: string, trimmed length 1..180, must not contain `/`, `\`, or chars `\u0000-\u001f\u007f`, must not be `.` or `..`.
- `contentType`: string matching `/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i`, ≤ 100 chars; if lowercased value ∈ `{text/html, application/xhtml+xml, image/svg+xml, text/javascript, application/javascript, application/x-msdownload, text/xml, application/xml}` → silently store as `application/octet-stream`.
- `size`: integer, `1 <= size <= MAX_UPLOAD_BYTES`.
- Presign TTL: `Math.min(60, Number(PRESIGN_TTL_SECONDS) || 60)` — **hard cap 60 regardless of env**.

#### Schemas

`FileSummary` (API shape — note ISO strings, not epoch):
```json
{ "fileId": "uuid", "fileName": "report.pdf", "contentType": "application/pdf", "size": 12345,
  "status": "ACTIVE", "createdAt": "2026-12-21T10:00:00.000Z", "expiresAt": "2026-12-28T10:00:00.000Z" }
```

1. `GET /health` → `200 {"status":"ok"}`
2. `POST /files/upload-url` body `{ "fileName": string, "contentType": string, "size": integer }`
   → `201 { "fileId", "uploadUrl", "method": "PUT", "headers": { "Content-Type": "<stored contentType>" }, "expiresIn": 60 }`
   Server: put FILE item with `status:"PENDING"`, `expiresAt = nowSec + 3600`; presign `PutObjectCommand({Bucket, Key, ContentType, ContentLength: size})`.
3. `POST /files/{fileId}/complete` (no body) → `200 FileSummary`
   - item missing / not owner / expired → 404 `not_found`; already ACTIVE → 200 (idempotent).
   - `HeadObject`: any error (403/404/NotFound) → 409 `not_uploaded`. `ContentLength !== size` → `DeleteObject` then 409 `size_mismatch`.
   - Update `status="ACTIVE"`, `expiresAt = nowSec + FILE_TTL_DAYS*86400` with `ConditionExpression: "#s = :pending"`.
4. `GET /files` → `200 { "files": FileSummary[] }` — Query `PK = USER#sub AND begins_with(SK, "FILE#")`, keep `status==="ACTIVE" && expiresAt > nowSec`, sort `createdAt` desc. (Paginate with `LastEvaluatedKey` until done.)
5. `GET /files/{fileId}/download-url` → `200 { "downloadUrl", "expiresIn": 60 }`; ACTIVE & unexpired else 404. Presign `GetObjectCommand({Bucket, Key, ResponseContentDisposition: <attachment>, ResponseContentType: contentType})`.
   Attachment header: `attachment; filename="<ascii fallback: non [A-Za-z0-9._ -] → _>"; filename*=UTF-8''<encodeURIComponent(fileName)>`.
6. `DELETE /files/{fileId}` → `204` (no body). Missing/not owner → 404. `DeleteObject` (ignore NoSuchKey), Query GSI1 `GSI1PK = FILE#<fileId>` and `DeleteItem` every returned item (file + its shares).
7. `POST /files/{fileId}/share` body `{ "expiresInHours"?: int 1..168 (default 24), "maxDownloads"?: int 1..100 (default 5) }`
   → `201 { "shareToken", "shareUrl": "<FRONTEND_URL>/share.html#t=<shareToken>", "expiresAt": ISO, "maxDownloads": int }`.
   File must be ACTIVE & unexpired (else 404). `share.expiresAt = min(nowSec + h*3600, file.expiresAt)`.
8. `GET /shares/{shareToken}` → `200 { "fileName", "contentType", "size", "expiresAt": ISO, "downloadsRemaining": int }`; no item → 404; expired or `downloadCount >= maxDownloads` → 410 `gone`.
9. `POST /shares/{shareToken}/download` → `200 { "downloadUrl", "expiresIn": 60, "downloadsRemaining": int }`.
   Atomic `UpdateItem` `SET downloadCount = downloadCount + :one` with `ConditionExpression: "attribute_exists(PK) AND downloadCount < maxDownloads AND expiresAt > :now"`, `ReturnValues: "ALL_NEW"`. On `ConditionalCheckFailedException` → `GetItem`: missing → 404, else 410.
10. `GET /auth/github/start` → `302` `Location: https://github.com/login/oauth/authorize?client_id=…&redirect_uri=<API_BASE_URL>/auth/github/callback&scope=read:user%20user:email&state=<state>&allow_signup=true`; response `cookies: ["__Host-gh_state=<state>; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600"]`; store STATE item (TTL 600 s).
11. `GET /auth/github/callback?code&state` (or `?error=`) → always `302` to `<FRONTEND_URL>/callback.html#github_code=<code>` on success or `<FRONTEND_URL>/callback.html#github_error=<reason>` with reason ∈ `access_denied | invalid_state | no_verified_email | account_exists | github_login_failed`. Always clear cookie: `__Host-gh_state=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`. See 2.6 for steps.
12. `POST /auth/github/exchange` body `{ "code": string }` → `200 { "idToken", "accessToken", "expiresIn": int }`; unknown/used/expired → `400 invalid_code`. Single use (atomic delete).

### 2.3 DynamoDB (`unoriginal-files-vault`)

`billing_mode = PAY_PER_REQUEST`; `hash_key = "PK"` (S), `range_key = "SK"` (S); GSI `GSI1` (`GSI1PK` S / `GSI1SK` S, projection `ALL`); TTL attribute **`expiresAt`** (Number, **epoch seconds**) enabled; PITR enabled; SSE default.
TTL deletion is lazy (up to ~48 h) → **code must always check `expiresAt > nowSec`**.

| Entity | PK | SK | GSI1PK | GSI1SK | Other attributes |
|---|---|---|---|---|---|
| File | `USER#<sub>` | `FILE#<fileId>` | `FILE#<fileId>` | `USER#<sub>` | `entityType:"FILE"`, `fileId`, `ownerSub`, `fileName`, `contentType`, `size`(N), `objectKey`, `status:"PENDING"\|"ACTIVE"`, `createdAt`(ISO S), `expiresAt`(N) |
| Share | `SHARE#<sha256hex(shareToken)>` | `META` | `FILE#<fileId>` | `SHARE#<sha256hex(shareToken)>` | `entityType:"SHARE"`, `fileId`, `ownerSub`, `objectKey`, `fileName`, `contentType`, `size`, `maxDownloads`(N), `downloadCount`(N, starts 0), `createdAt`, `expiresAt`(N) |
| OAuth state | `OAUTH_STATE#<sha256hex(state)>` | `META` | — | — | `entityType:"OAUTH_STATE"`, `expiresAt` = now+600 |
| OAuth code | `OAUTH_CODE#<sha256hex(code)>` | `META` | — | — | `entityType:"OAUTH_CODE"`, `idToken`, `accessToken`, `expiresIn`(N), `expiresAt` = now+60 |

Raw secrets (share token, state, code) are **never stored** — only their SHA-256 hex. Refresh tokens are **never stored or returned**.

### 2.4 Lambda configuration

Both: `runtime = "nodejs24.x"`, `architectures = ["arm64"]`, `memory_size = 256`, `timeout = 10` (github-oauth `15`), deployed from the **signed** S3 object, `code_signing_config_arn` set. **Do not set `reserved_concurrent_executions`** (new accounts have low concurrency quotas; apply fails). Never set `AWS_REGION` (reserved) — SDK reads it automatically.

| Env var | vault-api | github-oauth | Value |
|---|---|---|---|
| `TABLE_NAME` | ✅ | ✅ | `unoriginal-files-vault` |
| `VAULT_BUCKET` | ✅ | — | vault bucket name |
| `FRONTEND_URL` | ✅ | ✅ | `https://<cloudfront or custom domain>` — **no trailing slash** |
| `PRESIGN_TTL_SECONDS` | ✅ | — | `"60"` |
| `MAX_UPLOAD_BYTES` | ✅ | — | `"104857600"` |
| `FILE_TTL_DAYS` | ✅ | — | `"7"` |
| `API_BASE_URL` | — | ✅ | `aws_apigatewayv2_api.this.api_endpoint` (no trailing slash) |
| `USER_POOL_ID` | — | ✅ | pool id |
| `GITHUB_BROKER_CLIENT_ID` | — | ✅ | broker app client id |
| `GITHUB_CLIENT_ID_PARAM` | — | ✅ | `/unoriginal-files/github/client_id` |
| `GITHUB_CLIENT_SECRET_PARAM` | — | ✅ | `/unoriginal-files/github/client_secret` |
| `LOG_LEVEL` | ✅ | ✅ | `"info"` |

Zip layout (both zips identical content, forward-slash entry names):
```
package.json
src/vault-api.mjs
src/github-oauth.mjs
src/lib/*.mjs
node_modules/**        (production deps only)
```

### 2.5 `frontend/config.js` ⇄ `infra/outputs.tf`

Infra builds `local.frontend_config` and (a) outputs it as `frontend_config_json = jsonencode(local.frontend_config)`, (b) uploads S3 object key `config.js` with content exactly:
```js
window.VAULT_CONFIG = Object.freeze(<jsonencode(local.frontend_config)>);
```
Shape (all keys required, exact names):
```json
{
  "region": "ap-south-1",
  "apiBaseUrl": "https://abc123.execute-api.ap-south-1.amazonaws.com",
  "cognitoDomain": "https://unoriginal-files-123456789012.auth.ap-south-1.amazoncognito.com",
  "userPoolId": "ap-south-1_XXXX",
  "userPoolClientId": "xxxxxxxx",
  "redirectUri": "https://dxxxx.cloudfront.net/callback.html",
  "logoutUri": "https://dxxxx.cloudfront.net/",
  "googleEnabled": false,
  "githubEnabled": true,
  "maxUploadBytes": 104857600
}
```
`implementer-3` commits `frontend/config.js` with this exact shape and placeholder values (for local dev). Infra **excludes** `config.js` from the bulk upload and writes its generated one instead.

### 2.6 GitHub OAuth flow (github-oauth Lambda)

1. **start**: `state = randomToken(32)`; Put STATE item; 302 + `__Host-gh_state` cookie (2.2 #10). GitHub client id read from SSM.
2. **callback**:
   a. If `?error` → `access_denied`. Read cookie from `event.cookies` (array of `"name=value"`). Missing cookie or `!timingSafeEqual(cookie, state)` (check equal length first) → `invalid_state`.
   b. `DeleteItem` STATE with `ConditionExpression: "attribute_exists(PK)"`, `ReturnValues: "ALL_OLD"`; fail or `expiresAt <= nowSec` → `invalid_state`.
   c. `POST https://github.com/login/oauth/access_token` (`Accept: application/json`, JSON body `{client_id, client_secret, code, redirect_uri}`), then `GET https://api.github.com/user` and `GET https://api.github.com/user/emails` with headers `Authorization: Bearer <gh token>`, `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`, `User-Agent: unoriginal-files`. Every fetch uses `signal: AbortSignal.timeout(5000)`.
   d. Email = the entry with `primary && verified`, lowercased; none → `no_verified_email`.
   e. Cognito: `AdminGetUser({UserPoolId, Username: email})`.
      - `UserNotFoundException` → `AdminCreateUser({Username: email, MessageAction: "SUPPRESS", UserAttributes: [email, email_verified="true", custom:github_id=<String(github user id)>]})`.
      - exists but `custom:github_id` missing or different → `account_exists` (prevents takeover of email/password accounts).
   f. `password = randomToken(32) + "Aa1!"`; `AdminSetUserPassword({Permanent: true})`; `AdminInitiateAuth({AuthFlow: "ADMIN_USER_PASSWORD_AUTH", ClientId: GITHUB_BROKER_CLIENT_ID, AuthParameters: {USERNAME: email, PASSWORD: password}})`. If a `ChallengeName` is returned → `github_login_failed`.
   g. `code = randomToken(32)`; Put CODE item (idToken, accessToken, expiresIn, expiresAt now+60); 302 to `#github_code=<code>`.
   h. Any unexpected exception → `github_login_failed` (log error name only).
3. **exchange**: validate code regex; `DeleteItem` CODE (`attribute_exists(PK)`, `ALL_OLD`); fail/expired → 400 `invalid_code`; else 200 tokens.
SSM values cached per container (module-level promise), `GetParameter({WithDecryption: true})`.

---

## 3. Known pitfalls (READ — these broke previous attempts)

1. **Terraform provider vs `nodejs24.x`:** runtime enum validation is client-side. `nodejs24.x` was added to the AWS provider in late 2025 (6.x line). `~> 5.0` will fail `terraform validate`. **Use `version = "~> 6.0"`** in `required_providers` (coordinator decision pending — see board). `required_version = ">= 1.6"`.
2. **CloudFront ⇄ API Gateway cycle:** never put `cors_configuration` on `aws_apigatewayv2_api`; never make the API a CloudFront origin. (Architecture section.)
3. **IAM `s3:HeadObject` does not exist.** `HeadObject` is authorized by `s3:GetObject`. Without `s3:ListBucket`, HeadObject on a missing key returns **403** not 404 → backend treats any HeadObject error as `not_uploaded`.
4. **Package name** is `@aws-sdk/client-cognito-identity-provider` (not `client-cognito-idp`, not `cognito-identity`).
5. **SDK flexible checksums break browser presigned PUT** (SDK ≥ 3.729 adds `x-amz-checksum-crc32`/`x-amz-sdk-checksum-algorithm`). Create S3Client with `{ requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED" }`.
6. **Strict CSP:** zero `<script>` bodies, zero `<style>` blocks, zero `style="…"` attrs, zero `on*=` attrs, zero `javascript:` URLs, no `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`/`eval`/`new Function`/string `setTimeout`, no `localStorage`. Use `textContent`, `createElement`, `classList`, `hidden`, `addEventListener`.
7. **CloudFront default certificate ignores `minimum_protocol_version`** (forces TLSv1). `TLSv1.2_2021` only takes effect with a custom domain + ACM cert (must already exist in us-east-1, supplied by var — Terraform does NOT create it). Implement both branches.
8. **Signer profile names**: `^[a-zA-Z0-9_]{2,64}$` — no hyphens. Signer source bucket **must have versioning enabled** before the unsigned zip upload (`depends_on` the versioning resource) and the signing job must reference `version_id`.
9. **Don't attach `AWSLambdaBasicExecutionRole`** (Resource `*`). Create log groups in Terraform and grant `logs:CreateLogStream`, `logs:PutLogEvents` on `"${aws_cloudwatch_log_group.x.arn}:*"` only.
10. **SNS + CloudWatch alarms:** do NOT encrypt the topic with `alias/aws/sns` (alarms cannot publish to it). Leave SSE off (or use a CMK — not needed).
11. **HTTP API payload 2.0**: cookies come in `event.cookies` (array) and are returned via `cookies: []` in the response object, not `Set-Cookie` header. Query in `event.queryStringParameters`, path params in `event.pathParameters`, body may be base64 (`event.isBase64Encoded`).
12. **JWT authorizer 401s have no CORS headers** (browser sees a network `TypeError`). Frontend must check token expiry *before* calling and send the user to login when expired.
13. **Zip entries must use `/`** (Windows `Compress-Archive` writes `\` → Lambda can't find handler). Use the Node zip script in 4.2.
14. **Deterministic zips** (fixed mtime) → same etag → no needless re-sign/redeploy.
15. `lib-dynamodb` and `client-dynamodb` must be the **same exact version**; pin all six `@aws-sdk/*` to the **same** exact version.
16. `aws_s3_object` with `source` needs the zips **before** `terraform plan` → run backend packaging first.
17. `npm install` needs network; the sandbox blocks it (403). Run it with sandbox bypass (user approval). Do not fake a lockfile.
18. Bucket names: no dots (virtual-hosted HTTPS presigned URLs + CSP host must match `https://<bucket>.s3.ap-south-1.amazonaws.com`).
19. Cognito custom attributes in Terraform `schema` force pool replacement if changed later — define `github_id` (String, mutable, max 64) once.

---

## 4. Per-implementer tasks

### 4.1 `implementer-1` — `infra/`

Files: `versions.tf`, `variables.tf`, `locals.tf`, `s3.tf`, `cloudfront.tf`, `cognito.tf`, `dynamodb.tf`, `iam.tf`, `lambda.tf`, `apigateway.tf`, `ssm.tf`, `monitoring.tf`, `frontend_upload.tf`, `outputs.tf`, `terraform.tfvars.example`, `README.md` (deploy runbook); plus root `.gitignore` entries (section 1).

- **versions.tf**: `required_version = ">= 1.6"`; aws `~> 6.0` (pitfall 1); `provider "aws" { region = var.region, profile = var.aws_profile, default_tags { tags = { Project = "unoriginal-files", ManagedBy = "terraform" } } }`. **Only one provider (no us-east-1 alias).** `data "aws_caller_identity" "current" {}`.
- **variables.tf**: `region` (default `ap-south-1`, `validation { condition = var.region == "ap-south-1" }`), `aws_profile` (default `unoriginal-files`), `project_name` (default `unoriginal-files`), `cognito_domain_prefix` (default `""` → `unoriginal-files-${account_id}`), `alert_email` (default `""`), `google_client_id` (default `""`), `google_client_secret` (default `""`, sensitive), `custom_domain_name` (default `""`), `acm_certificate_arn` (default `""`), `backend_dist_dir` (default `"../backend/dist"`), `frontend_dir` (default `"../frontend"`).
- **locals.tf**: `account_id`, bucket names (2.1), `google_enabled = var.google_client_id != ""`, `frontend_url = var.custom_domain_name != "" ? "https://${var.custom_domain_name}" : "https://${aws_cloudfront_distribution.this.domain_name}"`, `cognito_domain_url = "https://${aws_cognito_user_pool_domain.this.domain}.auth.ap-south-1.amazoncognito.com"`, `vault_bucket_host = "https://${aws_s3_bucket.vault.bucket}.s3.ap-south-1.amazonaws.com"`, `frontend_config` (2.5).
- **s3.tf** (3 buckets: frontend, vault, artifacts): each with `aws_s3_bucket_public_access_block` (all 4 = true), `aws_s3_bucket_ownership_controls` (`BucketOwnerEnforced`), SSE `AES256`, bucket policy with `Deny` `s3:*` when `aws:SecureTransport = "false"` on bucket + `/*`. Frontend policy also `Allow` `s3:GetObject` to principal `cloudfront.amazonaws.com` on `${arn}/*` with condition `AWS:SourceArn = aws_cloudfront_distribution.this.arn`. Vault: `aws_s3_bucket_cors_configuration` → `allowed_origins = [local.frontend_url]`, `allowed_methods = ["PUT","GET"]`, `allowed_headers = ["content-type"]`, `expose_headers = ["ETag"]`, `max_age_seconds = 600`; lifecycle: expire prefix `uploads/` after 8 days, abort incomplete multipart after 1 day; versioning **off**. Artifacts: versioning **Enabled** (pitfall 8). Merge BPA dependency: bucket policies `depends_on` the BPA resource.
- **cloudfront.tf**: `aws_cloudfront_origin_access_control` (s3, sigv4, always). Distribution: one S3 origin (`bucket_regional_domain_name`), `default_root_object = "index.html"`, `is_ipv6_enabled = true`, `http_version = "http2and3"`, `price_class = "PriceClass_200"`, default behavior `viewer_protocol_policy = "redirect-to-https"`, methods GET/HEAD, `cache_policy_id = "658327ea-f89d-4fab-a63d-7e88639e58f6"` (Managed-CachingOptimized), `compress = true`, `response_headers_policy_id`. `aliases = custom ? [domain] : []`. `viewer_certificate`: custom → `acm_certificate_arn`, `ssl_support_method = "sni-only"`, `minimum_protocol_version = "TLSv1.2_2021"`; else `cloudfront_default_certificate = true` (pitfall 7 — document in README). No WAF (cost). No logging bucket.
  Response headers policy `unoriginal-files-security-headers`:
  - HSTS `max-age 63072000`, includeSubdomains, preload, override.
  - `content_type_options { override = true }`, `frame_options { frame_option = "DENY", override = true }`, `referrer_policy { referrer_policy = "no-referrer", override = true }`.
  - CSP (override=true), single line, exactly these directives:
    `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' ${aws_apigatewayv2_api.this.api_endpoint} ${local.cognito_domain_url} ${local.vault_bucket_host}; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; upgrade-insecure-requests`
    (must not reference CloudFront itself → no cycle).
  - `custom_headers_config`: `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()` and `Cross-Origin-Opener-Policy: same-origin` (override=true).
- **cognito.tf**: user pool `unoriginal-files-users`: `username_attributes = ["email"]`, `auto_verified_attributes = ["email"]`, password policy min 12 + upper/lower/number/symbol, `temporary_password_validity_days = 3`, `account_recovery_setting` verified_email, `admin_create_user_config { allow_admin_create_user_only = false }`, `schema { name = "github_id", attribute_data_type = "String", mutable = true, string_attribute_constraints { min_length = 1, max_length = 64 } }`, `mfa_configuration = "OFF"`, `deletion_protection = "INACTIVE"`. Domain `aws_cognito_user_pool_domain` (prefix per 2.1). Google IdP `count = local.google_enabled ? 1 : 0` (`provider_name = "Google"`, `authorize_scopes = "openid email profile"`, `attribute_mapping = { email = "email", username = "sub" }`).
  Web client `unoriginal-files-web`: `generate_secret = false`, `allowed_oauth_flows_user_pool_client = true`, `allowed_oauth_flows = ["code"]`, `allowed_oauth_scopes = ["openid","email","profile"]`, `callback_urls = ["${local.frontend_url}/callback.html"]`, `logout_urls = ["${local.frontend_url}/"]`, `supported_identity_providers = concat(["COGNITO"], local.google_enabled ? ["Google"] : [])`, `explicit_auth_flows = ["ALLOW_USER_SRP_AUTH","ALLOW_REFRESH_TOKEN_AUTH"]`, `prevent_user_existence_errors = "ENABLED"`, `enable_token_revocation = true`, id/access 60 min, refresh 1 day, `depends_on` Google IdP.
  Broker client `unoriginal-files-github-broker`: `generate_secret = false`, `explicit_auth_flows = ["ALLOW_ADMIN_USER_PASSWORD_AUTH","ALLOW_REFRESH_TOKEN_AUTH"]`, no OAuth flows, same token validity, `prevent_user_existence_errors = "ENABLED"`.
- **dynamodb.tf**: exactly 2.3.
- **ssm.tf**: two `aws_ssm_parameter` (client_id `String`, client_secret `SecureString` default `aws/ssm` key), value `"CHANGE_ME"`, `lifecycle { ignore_changes = [value] }`. README: set real values with `aws ssm put-parameter --overwrite --profile unoriginal-files --region ap-south-1`.
- **iam.tf**: two roles (trust `lambda.amazonaws.com` with `aws:SourceAccount` condition), inline policies via `aws_iam_policy_document`. **No `*` in any action or resource** (except the `:*` log-stream suffix on a specific log-group ARN).
  - vault-api: `logs:CreateLogStream`,`logs:PutLogEvents` → its log group `:*`; `dynamodb:GetItem`,`PutItem`,`UpdateItem`,`DeleteItem`,`Query` → table ARN + `${table_arn}/index/GSI1`; `s3:PutObject`,`s3:GetObject`,`s3:DeleteObject` → `${vault_arn}/uploads/*`.
  - github-oauth: logs (own group); `dynamodb:PutItem`,`DeleteItem` → table ARN; `ssm:GetParameter` → the two parameter ARNs; `cognito-idp:AdminGetUser`,`AdminCreateUser`,`AdminSetUserPassword`,`AdminInitiateAuth` → user pool ARN.
- **lambda.tf**: `aws_signer_signing_profile` (`name = "unoriginal_files_lambda"`, `platform_id = "AWSLambda-SHA384-ECDSA"`, `signature_validity_period { value = 5, type = "YEARS" }`); `aws_lambda_code_signing_config` (`allowed_publishers { signing_profile_version_arns = [profile.version_arn] }`, `policies { untrusted_artifact_on_deployment = "Enforce" }`). Per function (`for_each = { "vault-api" = …, "github-oauth" = … }` OK): `aws_s3_object` unsigned zip key `unsigned/<name>.zip`, `source = "${var.backend_dist_dir}/<name>.zip"`, `etag = filemd5(...)`, `depends_on` artifacts versioning; `aws_signer_signing_job` (`profile_name`, `source { s3 { bucket, key, version = aws_s3_object.x.version_id } }`, `destination { s3 { bucket = artifacts, prefix = "signed/" } }`, `ignore_signing_job_failure = false`); `aws_cloudwatch_log_group` `/aws/lambda/<function_name>` retention 14; `aws_lambda_function` with `s3_bucket = job.signed_object[0].s3[0].bucket`, `s3_key = job.signed_object[0].s3[0].key`, config/env per 2.4, `depends_on` log group; `aws_lambda_permission` (`apigateway.amazonaws.com`, `source_arn = "${api.execution_arn}/*/*"`).
- **apigateway.tf**: `aws_apigatewayv2_api "this"` (`protocol_type = "HTTP"`, name `unoriginal-files-api`, **no cors_configuration**). Two `AWS_PROXY` integrations (`payload_format_version = "2.0"`, `integration_method = "POST"`). JWT authorizer (2.2). Routes exactly the 13 in 2.2 (`authorization_type = "JWT"` + `authorizer_id` for `/files*`, `"NONE"` for others). Stage `$default`, `auto_deploy = true`, `default_route_settings { throttling_burst_limit = 50, throttling_rate_limit = 25 }`, `access_log_settings` → log group `/aws/apigateway/unoriginal-files-api` (retention 14) with JSON format `{"requestId":"$context.requestId","ip":"$context.identity.sourceIp","routeKey":"$context.routeKey","status":"$context.status","latency":"$context.responseLatency","authError":"$context.authorizer.error","integrationError":"$context.integrationErrorMessage"}`.
- **monitoring.tf**: SNS topic (no SSE, pitfall 10) + email subscription `count = var.alert_email != "" ? 1 : 0`. Alarms (period 300, 1 eval period, `treat_missing_data = "notBreaching"`, `alarm_actions = [topic]`):
  `api-4xx-spike` (AWS/ApiGateway `4xx`, dims `ApiId`, `Stage="$default"`, Sum ≥ 50), `api-5xx` (`5xx` Sum ≥ 5), `vault-api-errors` and `github-oauth-errors` (AWS/Lambda `Errors` Sum ≥ 1, dim `FunctionName`), `lambda-throttles` ×2 (`Throttles` Sum ≥ 1). (6 alarms ≤ 10 free.)
- **frontend_upload.tf**: `for_each = setsubtract(fileset(var.frontend_dir, "**"), ["config.js"])`, `content_type` by extension map (`html`→`text/html; charset=utf-8`, `css`→`text/css; charset=utf-8`, `js`→`text/javascript; charset=utf-8`, `json`→`application/json`, `svg`→`image/svg+xml`, `png`→`image/png`, `ico`→`image/x-icon`, `txt`→`text/plain; charset=utf-8`, default `application/octet-stream`), `etag = filemd5`, `cache_control = "no-cache"` for `.html`, else `public, max-age=300`. Plus `aws_s3_object "config_js"` key `config.js` (content per 2.5, `cache_control = "no-cache"`, `text/javascript; charset=utf-8`).
- **outputs.tf**: `frontend_url`, `api_base_url`, `cloudfront_distribution_id`, `user_pool_id`, `user_pool_client_id`, `github_broker_client_id`, `cognito_domain_url`, `vault_bucket`, `table_name`, `sns_topic_arn`, `github_callback_url` (`${api_endpoint}/auth/github/callback` — register in GitHub OAuth app), `frontend_config_json`.
- **README.md** runbook: (1) `cd backend; npm ci; npm audit --audit-level=moderate; npm run package` (2) `cd infra; terraform init; terraform fmt -check; terraform validate; terraform apply` (3) set SSM GitHub params (4) GitHub OAuth App callback = output `github_callback_url` (5) `aws cloudfront create-invalidation --paths "/*"` after frontend changes (6) cleanup `terraform destroy` (empty vault bucket first).

### 4.2 `implementer-2` — `backend/` (production code only; NO test files)

```
backend/
  package.json        "name":"unoriginal-files-backend","private":true,"type":"module","engines":{"node":">=24"}
                      scripts: {"test":"node --test test/","audit":"npm audit --audit-level=moderate","package":"node scripts/package.mjs"}
                      dependencies: exactly the 6 @aws-sdk packages, all the SAME exact version (e.g. "3.9xx.0"), no ^ or ~
                      devDependencies: none
  package-lock.json   generated by real `npm install` (network; pitfall 17)
  .npmrc              save-exact=true
  .gitignore          node_modules/ dist/
  src/vault-api.mjs
  src/github-oauth.mjs
  src/lib/config.mjs      loadVaultConfig(env=process.env) / loadGithubConfig(env) → Object.freeze({...}); throw on missing required var
  src/lib/clients.mjs     lazy singletons: getS3(), getDdbDoc(), getCognito(), getSsm(); S3 with pitfall-5 options; DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } })
  src/lib/http.mjs        corsHeaders(frontendUrl), json(status, body, cfg), noContent(cfg), redirect(location, cookies=[]), preflight(cfg), parseJsonBody(event, maxBytes=8192), getClaims(event)
  src/lib/errors.mjs      class HttpError extends Error { constructor(status, code, message) }
  src/lib/validation.mjs  validateFileId, validateToken, sanitizeFileName, normalizeContentType, validateSize, resolvePresignTtl(env) (min(60,…)), contentDisposition(fileName), parseShareOptions(body)
  src/lib/crypto.mjs      randomToken(bytes=32) → base64url; sha256Hex(str); safeEqual(a,b)
  src/lib/repo.mjs        data-access fns taking ({ ddb, tableName }, ...) — fileKey(sub,id), shareKey(hash), etc.
  src/lib/log.mjs         log(level, msg, fields) → console.log(JSON.stringify(...)), redacts keys matching /token|authorization|secret|password|url|code|cookie/i
  scripts/package.mjs     builds both zips
  README.md
```

**Dependency injection (required so qa-tester can test without AWS):**
```js
// src/vault-api.mjs
export function createVaultHandler(deps) { /* deps: { config, s3, ddb, presign, now, randomId } */
  return async function handler(event) { /* switch (event.routeKey) … */ };
}
let _default;
export const handler = async (event, context) => {
  _default ??= createVaultHandler(defaultVaultDeps()); // AWS clients created lazily, NOT at import time
  return _default(event, context);
};
```
- `presign` signature = `getSignedUrl` from `@aws-sdk/s3-request-presigner`: `(client, command, { expiresIn }) => Promise<string>`.
- `now` = `() => number` (epoch **ms**); `nowSec = Math.floor(now()/1000)`.
- `randomId` = `() => crypto.randomUUID()`.
- `s3` / `ddb` / `cognito` / `ssm` are objects with `.send(command)` (tests inspect `command.constructor.name` and `command.input`). Always use the Command classes (`PutObjectCommand`, `HeadObjectCommand`, `GetCommand`, `PutCommand`, `UpdateCommand`, `DeleteCommand`, `QueryCommand`, `AdminGetUserCommand`, …).
- `createGithubOAuthHandler(deps)` with `deps: { config, ddb, cognito, ssm, fetch, now, randomToken }` and the same lazy `handler` export.
- Importing either module must not throw when env vars are absent (config loaded inside the lazy default).
- All handler errors caught at top level: `HttpError` → its status; anything else → log `{errorName}` + 500 `internal_error`. Never return a non-HTTP-shaped object.

**scripts/package.mjs** (no external deps): `rm -rf dist` → copy nothing; read files from `package.json`, `src/**`, `node_modules/**` (fail with clear message if `node_modules/@aws-sdk/client-s3` missing → "run npm ci first"); write a ZIP (local file headers + central directory + EOCD, `zlib.deflateRawSync`, `zlib.crc32`, method 8, DOS date fixed 1980-01-01 00:00, entries sorted, names with `/`) to `dist/vault-api.zip` and copy bytes to `dist/github-oauth.zip`; print size + SHA-256 of each. If > 65535 entries, use ZIP64 **or** fail loudly (node_modules for 6 SDK clients is ~ a few thousand files — fine).

### 4.3 `implementer-3` — `frontend/`

```
frontend/
  index.html        vault app
  callback.html     OAuth landing (Cognito ?code / GitHub #github_code / #github_error)
  share.html        public share download page
  config.js         placeholder VAULT_CONFIG (exact 2.5 shape)
  css/app.css
  js/auth.js        PKCE login/logout, token exchange, session in sessionStorage
  js/api.js         fetch wrapper (adds Bearer ID token, JSON, error → Error with .status/.code)
  js/app.js         index page logic
  js/callback.js    callback page logic
  js/share.js       share page logic
  js/dom.js         tiny helpers: el(tag, {className, text, attrs}), clear(node), show/hide via hidden
  favicon.svg       (optional; SVG served with correct type)
```
- Every HTML page: `<meta charset="utf-8">`, viewport, `<link rel="stylesheet" href="/css/app.css">`, `<script src="/config.js"></script>` then `<script type="module" src="/js/<page>.js"></script>`. **No inline anything** (pitfall 6). No external URLs in HTML.
- `sessionStorage` keys only: `vault.pkce` → `{verifier, state, createdAt}`; `vault.session` → `{idToken, accessToken, expiresAt(ms), email}`. Never store refresh tokens. Never use `localStorage`.
- **Login (email/password or Google):** verifier = 64-char base64url from `crypto.getRandomValues(new Uint8Array(48))`; challenge = base64url(SHA-256(verifier)) via `crypto.subtle.digest`; state = base64url(32 random bytes). Redirect to `${cognitoDomain}/oauth2/authorize?response_type=code&client_id=${userPoolClientId}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=openid%20email%20profile&state=…&code_challenge=…&code_challenge_method=S256&identity_provider=COGNITO` (Google button: `identity_provider=Google`, shown only if `googleEnabled`).
- **callback.js:** if `?code&state`: verify `state === vault.pkce.state` (else error), POST `${cognitoDomain}/oauth2/token` with `Content-Type: application/x-www-form-urlencoded`, body `grant_type=authorization_code&client_id&code&redirect_uri&code_verifier`; save session (`expiresAt = Date.now() + expires_in*1000`, email from decoded ID-token payload — decode only for display; never trust it for auth). If `#github_code=`: POST `${apiBaseUrl}/auth/github/exchange` `{code}` → save session. If `#github_error=`: show friendly message from a fixed map. Always `history.replaceState(null, "", "/callback.html")` immediately after reading params, remove `vault.pkce`, then `location.replace("/")` on success.
- **GitHub button** (shown if `githubEnabled`): `location.assign(apiBaseUrl + "/auth/github/start")`.
- **Logout:** clear `vault.session`, `location.assign(`${cognitoDomain}/logout?client_id=…&logout_uri=${encodeURIComponent(logoutUri)}`)`.
- **api.js:** before any authed call, if no session or `expiresAt - 30000 < Date.now()` → clear session and show login (pitfall 12). Bearer = `idToken`. Parse `{error,message}` bodies.
- **Upload:** `<input type="file">` → reject if `size > maxUploadBytes` or 0 → `POST /files/upload-url {fileName: file.name, contentType: file.type || "application/octet-stream", size: file.size}` → `fetch(uploadUrl, {method:"PUT", headers: res.headers, body: file})` (no Authorization header!) → `POST /files/{id}/complete` → reload list. Show status text via `textContent`.
- **List:** table rows built with `createElement`; buttons Download (`GET …/download-url` → `location.assign(downloadUrl)`), Share (prompt-free small form: hours select 1/24/72/168, max downloads 1/5/10 → `POST …/share` → show `shareUrl` in a readonly `<input>` + Copy button using `navigator.clipboard.writeText`), Delete (`confirm()` → `DELETE`). Human-readable size and expiry.
- **share.html / share.js:** token = `new URLSearchParams(location.hash.slice(1)).get("t")`; then keep the hash (user may reload); never send the token anywhere except the API path. `GET /shares/{t}` → show name/size/expiry/remaining; button → `POST /shares/{t}/download` → `location.assign(downloadUrl)`. 404/410 → friendly message. No login required.
- CSS: simple, responsive, accessible (labels, focus states, `[hidden]{display:none!important}`); no `@import` of remote fonts.

---

## 5. Acceptance criteria (qa-tester + reviewer)

Each item is pass/fail. Commands run from repo root in PowerShell.

### A. Package-side
- A1 `backend/package.json` has exactly the 6 deps `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`, `@aws-sdk/client-dynamodb`, `@aws-sdk/lib-dynamodb`, `@aws-sdk/client-cognito-identity-provider`, `@aws-sdk/client-ssm`, all matching `^\d+\.\d+\.\d+$` and identical; no devDependencies.
- A2 `backend/package-lock.json` exists, `lockfileVersion` ≥ 3, and its root `packages[""].dependencies` equals package.json deps.
- A3 `cd backend; npm ci; npm audit --audit-level=moderate` → exit 0, "found 0 vulnerabilities".
- A4 `npm run package` → `backend/dist/vault-api.zip` and `github-oauth.zip` exist; entries include `src/vault-api.mjs`, `src/github-oauth.mjs`, `package.json`, `node_modules/@aws-sdk/client-s3/package.json`; **no entry contains `\`**; running it twice yields identical SHA-256.
- A5 `node --check` passes for every `.mjs` in `backend/src`, `backend/scripts` and every `.js` in `frontend/js`, `frontend/config.js`.
- A6 Infra has `aws_signer_signing_profile` with `platform_id = "AWSLambda-SHA384-ECDSA"`, a code signing config with `untrusted_artifact_on_deployment = "Enforce"`, and **both** `aws_lambda_function`s set `code_signing_config_arn` and deploy from `signed_object` (no `filename =`).

### B. Server-side
- B1 Every route whose key contains `/files` has `authorization_type = "JWT"`; the other 7 routes are `NONE`; exactly 13 routes, keys identical to 2.2.
- B2 No IAM policy document contains `"*"` as an action or a bare `*` resource; no `s3:HeadObject`; no `AWSLambdaBasicExecutionRole`; two distinct roles; actions match 4.1 iam.tf exactly (no extras).
- B3 All 3 buckets: BPA 4×true, SecureTransport deny, SSE. Frontend readable only via OAC + `AWS:SourceArn`. Vault CORS origin = frontend URL only, methods PUT/GET.
- B4 DynamoDB: PAY_PER_REQUEST, PK/SK, GSI1 (GSI1PK/GSI1SK), TTL `expiresAt` enabled.
- B5 ≥ 6 CloudWatch alarms with `alarm_actions` → SNS topic; topic has no `alias/aws/sns`.
- B6 `aws_apigatewayv2_api` has no `cors_configuration`; CloudFront has no API origin; `terraform validate` (when terraform is available) reports no cycle.
- B7 Cost guard: grep `infra/*.tf` finds none of `aws_instance`, `aws_db_instance`, `aws_rds_`, `aws_nat_gateway`, `aws_lb`, `aws_alb`, `aws_vpc`, `aws_vpc_endpoint`, `lambda_function_association`, `aws_cloudfront_function`, `aws_cloudformation_stack_set`, `aws_wafv2`, `provider "aws" {` with `alias`, any region string other than `ap-south-1`, `reserved_concurrent_executions`.
- B8 Lambdas: `nodejs24.x`, `arm64`, env vars exactly per 2.4, no `AWS_REGION`.

### C. Backend behavior (qa-tester unit tests with injected fakes, `node --test backend/test/`)
- C1 Importing both modules with empty env does not throw.
- C2 `OPTIONS /{proxy+}` → 204 with exact CORS headers; every response has `Access-Control-Allow-Origin === FRONTEND_URL` and `Cache-Control: no-store`.
- C3 JWT route with no `claims.sub` → 401.
- C4 upload-url: valid → 201, `expiresIn === 60`, presign called with `expiresIn <= 60` even when `PRESIGN_TTL_SECONDS="3600"`; S3 key `uploads/<sub>/<fileId>`; invalid fileName (`../x`, `a/b`, 181 chars, control char) → 400; size 0 / > max → 400; `text/html` stored as `application/octet-stream`; body > 8192 bytes → 413.
- C5 complete: HeadObject throws → 409 `not_uploaded`; size mismatch → 409 `size_mismatch` + DeleteObject sent; success → 200 ACTIVE; other user's file → 404.
- C6 list returns only ACTIVE unexpired items of caller, ISO dates.
- C7 download-url → `ResponseContentDisposition` starts with `attachment;`, expiresIn 60.
- C8 delete → 204 and DeleteItem sent for file + every GSI1 share item.
- C9 share: created token matches `/^[A-Za-z0-9_-]{43}$/`; stored PK is `SHARE#` + sha256 hex (token itself not in any stored item); expiry capped at file expiry; GET → 200/404/410 cases; POST download condition failure → 410 (exists) / 404 (missing).
- C10 github start → 302 to github.com with `state` equal to cookie value; cookie has `__Host-`, `Secure`, `HttpOnly`, `SameSite=Lax`.
- C11 callback: mismatched cookie/state → 302 `#github_error=invalid_state`; state replay (DeleteItem condition fail) → `invalid_state`; existing user without matching `custom:github_id` → `account_exists`; success → 302 `#github_code=<43 chars>`; `Location` never contains `idToken`/`accessToken`/`eyJ`.
- C12 exchange: first call 200 with tokens; second call with same code → 400 `invalid_code`; expired → 400.
- C13 No `console.*` output in any test run contains a token, presigned URL, or code value.

### D. User-side / frontend
- D1 CloudFront: `redirect-to-https`; custom-cert branch sets `TLSv1.2_2021`; response headers policy has HSTS (≥ 31536000, includeSubdomains), CSP string exactly per 4.1, nosniff, DENY, `no-referrer`, `Permissions-Policy`.
- D2 Static scan of `frontend/**/*.html`: no `<script>` with body, no `<style`, no `style=`, no ` on[a-z]+=`, no `javascript:`, no `http://`, no external `https://` URL.
- D3 Static scan of `frontend/**/*.js`: no `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval(`, `new Function`, `localStorage`; `sessionStorage` used only with keys `vault.pkce`/`vault.session`.
- D4 PKCE uses `S256`, `crypto.getRandomValues` and `crypto.subtle.digest('SHA-256', …)`; `state` checked in callback; URL params/fragment cleared via `history.replaceState` before network calls complete.
- D5 `frontend/config.js` keys == `local.frontend_config` keys == 2.5 list (10 keys).
- D6 Presigned PUT sends no `Authorization` header; upload flow calls complete afterwards.

### E. Reviewer-only
- E1 Section 3 pitfalls each verified absent.
- E2 No secret values committed (`*.tfvars`, real GitHub/Google secrets). `terraform.tfvars.example` uses placeholders.
- E3 Errors never leak AWS SDK messages/stack traces to clients; logs redact per `log.mjs`.
- E4 Every file is inside its owner's paths (section 1).
