# Secure File Vault — Implementation Spec (v1.1 — Live Baseline)

- **Author:** `architect-2` (consolidated from `architect` v1 `docs/SPEC.md` and synced to verified commit `7ecf976`)
- **Audience:** `implementer` (`Gemini Helium (Medium)`), `qa-tester`, `reviewer` (`Gemini Neon (Medium)`)
- **Related docs:** [architect-infrastructure-plan.md](architect-infrastructure-plan.md) · [architect-decisions.md](architect-decisions.md)

Read **Sections 0–3** before making changes. Contracts in **Section 2** are binding: do not rename keys, routes, env vars, or table attributes without updating this spec first.

---

## 0. Global Rules & 3 Security Pillars

- **Region & Profile (`AGENTS.md`):** **`ap-south-1`** only; AWS profile **`unoriginal-files`**; single Terraform AWS provider (no `us-east-1` alias).
- **$0 Hourly Cost Guard:** **NO** EC2, RDS, NAT Gateway, ALB/NLB, VPC/VPC endpoints, Lambda@Edge, CloudFront Functions, WAFv2, StackSets, cross-Region replication, multi-Region KMS keys, or Route 53 latency/geo/failover routing.
- **Allowed AWS Services:** CloudFront, S3, Cognito, API Gateway HTTP API (v2), Lambda, DynamoDB, SSM Parameter Store (Standard), IAM, AWS Signer, CloudWatch (Logs + Alarms), SNS.
- **3 Security Pillars:**
  1. **User-Side:** CloudFront HTTPS redirect + strict Response Headers Policy (CSP, HSTS 2y preload, `DENY`, `nosniff`, `no-referrer`, `Permissions-Policy`, `COOP`), Cognito PKCE `S256` (+ optional Google IdP) + GitHub OAuth broker (`__Host-gh_state` cookie + 60s single-use code), 60s hard-capped presigned S3 URLs, strict-CSP zero-inline-script/zero-`innerHTML`/`sessionStorage`-only frontend.
  2. **Server-Side:** Cognito JWT authorizer on all 6 `/files*` routes + defense-in-depth `claims.sub` check, 2 separate least-privilege IAM roles (`aws:SourceAccount` trust, zero `*` wildcards, zero `AWSLambdaBasicExecutionRole`), 3 private S3 buckets (BPA 4×true, `BucketOwnerEnforced`, `AES256`, HTTPS-only Deny, OAC + `AWS:SourceArn`, strict vault CORS), DynamoDB `PAY_PER_REQUEST` + TTL + PITR + SSE, 6 CloudWatch Alarms → SNS.
  3. **Package-Side:** Exact-pinned minimal `@aws-sdk/*` deps (`3.1194.0`, zero `devDependencies`, `npm audit` 0 vulns), deterministic dependency-free ZIP packager (`scripts/package.mjs`, forward-slash paths), AWS Signer (`AWSLambda-SHA384-ECDSA`) with `untrusted_artifact_on_deployment = "Enforce"` on both Lambdas.
- **Secret Hygiene:** Never log `Authorization` headers, JWTs, presigned URLs, OAuth codes/states, client secrets, cookies, or share tokens.
- **Runtime Standards:** Backend uses Node.js 24 ESM (`.mjs`, `"type": "module"`). Frontend uses plain ES modules (no bundler, no framework, no external CDNs).

### Cycle-Breaking Architecture (Binding)

```
Browser ──HTTPS──> CloudFront (OAC) ──> S3 frontend bucket (private)
   │  fetch (CORS, Bearer ID token)
   ├──────────────> API Gateway HTTP API ($default) ──> Lambda vault-api ──> DynamoDB, S3 vault
   │                                                └──> Lambda github-oauth ──> DynamoDB, Cognito, SSM, GitHub
   ├── PUT/GET presigned URL (<= 60s) ──> S3 vault bucket (private, CORS = frontend origin only)
   └── Hosted UI / oauth2/token (PKCE S256) ──> Cognito domain
```

- `aws_apigatewayv2_api` has **no** `cors_configuration` and is **not** a CloudFront origin.
- `vault-api` answers CORS headers on every response and handles `OPTIONS /{proxy+}` using `FRONTEND_URL`.
- Result: CloudFront CSP `connect-src` references the exact API endpoint with zero Terraform dependency cycle.

---

## 1. File Ownership Map (Disjoint)

| Role | Owns (create/edit) | Must NOT touch |
|---|---|---|
| `architect` / `architect-2` | `documents/architect-*.md` | `infra/**`, `backend/**`, `frontend/**`, `backend/test/**`, `security-qa/**` |
| `implementer` (infra track) | `infra/**`, root `.gitignore` | `backend/**`, `frontend/**`, `tests/**`, `security-qa/**`, `documents/**` |
| `implementer` (backend track) | `backend/{package.json,package-lock.json,.npmrc,.gitignore,README.md}`, `backend/src/**`, `backend/scripts/**` | `backend/test/**`, `infra/**`, `frontend/**`, `security-qa/**`, `documents/**` |
| `implementer` (frontend track) | `frontend/**` | `infra/**`, `backend/**`, `security-qa/**`, `documents/**` |
| `qa-tester` | `backend/test/**`, `tests/**`, `security-qa/**` | All production code and `documents/**` |
| `reviewer` | Read-only | Everything |

---

## 2. Shared Contracts (Binding)

### 2.1 Resource Names & Paths

| Resource | Exact Value |
|---|---|
| `project_name` | `unoriginal-files` |
| DynamoDB table | `unoriginal-files-vault` |
| S3 buckets | `unoriginal-files-frontend-${account_id}`, `unoriginal-files-vault-${account_id}`, `unoriginal-files-artifacts-${account_id}` |
| Lambda functions | `unoriginal-files-vault-api`, `unoriginal-files-github-oauth` |
| Lambda handlers | `src/vault-api.handler`, `src/github-oauth.handler` |
| Packaged ZIPs | `backend/dist/vault-api.zip`, `backend/dist/github-oauth.zip` |
| AWS Signer profile | `unoriginal_files_lambda` (underscores only; hyphens invalid) |
| SSM parameters | `/unoriginal-files/github/client_id` (`String`), `/unoriginal-files/github/client_secret` (`SecureString`) |
| SNS topic | `unoriginal-files-security-alerts` |
| Cognito domain prefix | `unoriginal-files-${account_id}` (overridable via `var.cognito_domain_prefix`) |
| S3 vault object key | `uploads/${sub}/${fileId}` |

### 2.2 HTTP API Routes (13 Routes, Payload Format 2.0, Stage `$default`)

Lambdas dispatch on exact `event.routeKey`:

| # | `routeKey` | Lambda | Auth |
|---|---|---|---|
| 1 | `GET /health` | `vault-api` | `NONE` |
| 2 | `OPTIONS /{proxy+}` | `vault-api` | `NONE` (CORS preflight → `204`) |
| 3 | `POST /files/upload-url` | `vault-api` | `JWT` |
| 4 | `POST /files/{fileId}/complete` | `vault-api` | `JWT` |
| 5 | `GET /files` | `vault-api` | `JWT` |
| 6 | `GET /files/{fileId}/download-url` | `vault-api` | `JWT` |
| 7 | `DELETE /files/{fileId}` | `vault-api` | `JWT` |
| 8 | `POST /files/{fileId}/share` | `vault-api` | `JWT` |
| 9 | `GET /shares/{shareToken}` | `vault-api` | `NONE` |
| 10 | `POST /shares/{shareToken}/download` | `vault-api` | `NONE` |
| 11 | `GET /auth/github/start` | `github-oauth` | `NONE` |
| 12 | `GET /auth/github/callback` | `github-oauth` | `NONE` |
| 13 | `POST /auth/github/exchange` | `github-oauth` | `NONE` |

- **JWT Authorizer:** `identity_sources = ["$request.header.Authorization"]`, issuer `https://cognito-idp.ap-south-1.amazonaws.com/${user_pool_id}`, audience `[web_client_id, github_broker_client_id]`.
- **Token & Owner:** Frontend sends Cognito **ID token** (`Authorization: Bearer <idToken>`). Backend reads `event.requestContext?.authorizer?.jwt?.claims?.sub`; missing `sub` on any JWT route → `401 unauthorized`.

#### Common Response & Validation Rules

- **Standard headers (all JSON/204 responses):** `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Access-Control-Allow-Origin: <FRONTEND_URL>` (exact, never `*`), `Vary: Origin`, plus `Content-Type: application/json; charset=utf-8` on JSON responses.
- **Preflight (`OPTIONS /{proxy+}` → `204`):** adds `Access-Control-Allow-Methods: GET,POST,DELETE,OPTIONS`, `Access-Control-Allow-Headers: authorization,content-type`, `Access-Control-Max-Age: 600`.
- **Error shape:** `{ "error": "<code>", "message": "<short safe text>" }` — codes: `400` (`bad_request`, `invalid_code`), `401` (`unauthorized`), `404` (`not_found`), `409` (`not_uploaded`, `size_mismatch`), `410` (`gone`), `413` (`payload_too_large` when decoded body > 8192 bytes), `500` (`internal_error`).
- **Validation:**
  - `fileId`: UUIDv4 regex `/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/`.
  - `shareToken`: newly created tokens are 16-char base64url (12 random bytes = 96-bit entropy, `/^[A-Za-z0-9_-]{16}$/`); read/download endpoints accept both 16-char compact tokens and legacy 43-char tokens (`/^(?:[A-Za-z0-9_-]{16}|[A-Za-z0-9_-]{43})$/`).
  - OAuth `code` / `state`: strictly 43-char base64url `/^[A-Za-z0-9_-]{43}$/` (32 random bytes, no padding).
  - `fileName`: trimmed length `1..180`, no `/`, `\`, control chars (`\u0000-\u001f\u007f`), not `.` or `..`.
  - `contentType`: `/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i`, ≤ 100 chars; dangerous active types (`text/html`, `application/xhtml+xml`, `image/svg+xml`, `text/javascript`, `application/javascript`, `application/x-msdownload`, `text/xml`, `application/xml`) are stored as `application/octet-stream`.
  - `size`: integer `1..MAX_UPLOAD_BYTES` (`104857600`, 100 MiB).
  - **Presign TTL:** `Math.min(60, Number(PRESIGN_TTL_SECONDS) || 60)` — hard-capped at **60 seconds**.

#### Endpoint Contracts

- `GET /health` → `200 { "status": "ok" }`
- `POST /files/upload-url` `{ fileName, contentType, size }` → `201 { fileId, uploadUrl, method: "PUT", headers: { "Content-Type" }, expiresIn: 60 }`. Stores `PENDING` item (`expiresAt = nowSec + 3600`); presigns `PutObjectCommand` with `ContentType` and `ContentLength`.
- `POST /files/{fileId}/complete` → `200 FileSummary` (`fileId, fileName, contentType, size, status, createdAt ISO, expiresAt ISO`). Missing/not-owner/expired → `404`; already `ACTIVE` → `200` idempotent. `HeadObject` error (incl. 403) → `409 not_uploaded`. `ContentLength !== size` → `DeleteObject` + `409 size_mismatch`. Conditional update `#s = :pending` → `ACTIVE`, `expiresAt = nowSec + FILE_TTL_DAYS * 86400`.
- `GET /files` → `200 { files: FileSummary[] }`. Paginates `PK = USER#<sub>`, `begins_with(SK, "FILE#")`, filters `status === "ACTIVE" && expiresAt > nowSec`, sorts `createdAt` desc.
- `GET /files/{fileId}/download-url` → `200 { downloadUrl, expiresIn: 60 }`. `ACTIVE` & unexpired only; presigns `GetObjectCommand` with `ResponseContentDisposition: attachment; filename="..."; filename*=UTF-8''...` and `ResponseContentType`.
- `DELETE /files/{fileId}` → `204`. Verifies owner (`404` if missing), `DeleteObject` (ignores `NoSuchKey`), queries `GSI1` (`GSI1PK = FILE#<fileId>`) and deletes file + all associated share items.
- `POST /files/{fileId}/share` `{ expiresInHours?: 1..168 (24), maxDownloads?: 1..100 (5) }` → `201 { shareToken, shareUrl: "<FRONTEND_URL>/s#<shareToken>", expiresAt ISO, maxDownloads }`. Generates 12-byte (16-char base64url) `shareToken`; expiry capped at `file.expiresAt`. Frontend `share.js` (served at both `/s` via S3 key `s` and `/share.html`) parses both `#<token>` and legacy `#t=<token>`.
- `GET /shares/{shareToken}` → `200 { fileName, contentType, size, expiresAt ISO, downloadsRemaining }`; missing → `404`; expired or `downloadCount >= maxDownloads` → `410 gone`.
- `POST /shares/{shareToken}/download` → `200 { downloadUrl, expiresIn: 60, downloadsRemaining }`. Atomic `UpdateCommand` (`downloadCount = downloadCount + :one`, condition `attribute_exists(PK) AND downloadCount < maxDownloads AND expiresAt > :now`, `ALL_NEW`). On `ConditionalCheckFailedException`, `GetCommand` distinguishes `404` vs `410`.
- `GET /auth/github/start` → `302` to GitHub authorize URL (`scope=read:user%20user:email`, `redirect_uri=<API_BASE_URL>/auth/github/callback`, `state`), sets cookie `__Host-gh_state=<state>; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600`, writes `OAUTH_STATE` item (600s TTL).
- `GET /auth/github/callback` → always `302` to `<FRONTEND_URL>/callback.html#github_code=<code>` or `#github_error=<access_denied|invalid_state|no_verified_email|account_exists|github_login_failed>` and clears `__Host-gh_state` (`Max-Age=0`). Rejects empty `state` or `cookieState` before `safeEqual` / DynamoDB delete (Phase 4 hardening). Exchanges GitHub code (`AbortSignal.timeout(5000)`), requires `primary && verified` email, prevents takeover by matching `custom:github_id` on existing Cognito users, authenticates via Cognito broker `ADMIN_USER_PASSWORD_AUTH`, stores 60s single-use `OAUTH_CODE`.
- `POST /auth/github/exchange` `{ code }` → atomic `DeleteCommand` on `OAUTH_CODE#<sha256>`, checks `expiresAt > nowSec`; returns `200 { idToken, accessToken, expiresIn }` or `400 invalid_code`.

### 2.3 DynamoDB Schema (`unoriginal-files-vault`)

`PAY_PER_REQUEST`, `PK` (S), `SK` (S), `GSI1` (`GSI1PK` S, `GSI1SK` S, `ALL`), TTL on `expiresAt` (epoch seconds, Number), PITR enabled, SSE enabled. Code **must** always enforce `expiresAt > nowSec` because DynamoDB TTL deletion is asynchronous.

| Entity | `PK` | `SK` | `GSI1PK` | `GSI1SK` | Key Attributes |
|---|---|---|---|---|---|
| `FILE` | `USER#<sub>` | `FILE#<fileId>` | `FILE#<fileId>` | `USER#<sub>` | `entityType`, `fileId`, `ownerSub`, `fileName`, `contentType`, `size`, `objectKey`, `status` (`PENDING`\|`ACTIVE`), `createdAt` (ISO), `expiresAt` (N) |
| `SHARE` | `SHARE#<sha256hex(token)>` | `META` | `FILE#<fileId>` | `SHARE#<sha256hex(token)>` | `entityType`, `fileId`, `ownerSub`, `objectKey`, `fileName`, `contentType`, `size`, `maxDownloads` (N), `downloadCount` (N), `createdAt` (ISO), `expiresAt` (N) |
| `OAUTH_STATE` | `OAUTH_STATE#<sha256hex(state)>` | `META` | — | — | `entityType`, `expiresAt` (`now+600`) |
| `OAUTH_CODE` | `OAUTH_CODE#<sha256hex(code)>` | `META` | — | — | `entityType`, `idToken`, `accessToken`, `expiresIn` (N), `expiresAt` (`now+60`) |

Raw share tokens, OAuth states, and OAuth codes are never persisted; refresh tokens are never persisted or returned.

### 2.4 Lambda Runtime, Env Vars & Dependencies

Both functions: `nodejs24.x`, `arm64`, `256` MB, `code_signing_config_arn` (`Enforce`), deployed from `aws_signer_signing_job.*.signed_object`, no `reserved_concurrent_executions`, no `AWS_REGION` env var. Timeouts: `vault-api` = `10`s, `github-oauth` = `15`s.

| Env Var | `vault-api` | `github-oauth` | Value |
|---|---|---|---|
| `TABLE_NAME` | Yes | Yes | `unoriginal-files-vault` |
| `VAULT_BUCKET` | Yes | — | Vault bucket name |
| `FRONTEND_URL` | Yes | Yes | `https://<cloudfront or custom domain>` (no trailing `/`) |
| `PRESIGN_TTL_SECONDS` | Yes | — | `"60"` |
| `MAX_UPLOAD_BYTES` | Yes | — | `"104857600"` |
| `FILE_TTL_DAYS` | Yes | — | `"7"` |
| `API_BASE_URL` | — | Yes | `aws_apigatewayv2_api.this.api_endpoint` (no trailing `/`) |
| `USER_POOL_ID` | — | Yes | Cognito User Pool ID |
| `GITHUB_BROKER_CLIENT_ID` | — | Yes | Broker client ID |
| `GITHUB_CLIENT_ID_PARAM` | — | Yes | `/unoriginal-files/github/client_id` |
| `GITHUB_CLIENT_SECRET_PARAM` | — | Yes | `/unoriginal-files/github/client_secret` |
| `LOG_LEVEL` | Yes | Yes | `"info"` |

**Backend dependencies (`backend/package.json`, exact-pinned to `3.1194.0`, zero `devDependencies`):**
`@aws-sdk/client-cognito-identity-provider`, `@aws-sdk/client-dynamodb`, `@aws-sdk/client-s3`, `@aws-sdk/client-ssm`, `@aws-sdk/lib-dynamodb`, `@aws-sdk/s3-request-presigner`.

**Dependency injection contract (offline testing):**
- `backend/src/vault-api.mjs` exports `createVaultHandler({ config, s3, ddb, presign, now, randomId })` and lazy `handler`.
- `backend/src/github-oauth.mjs` exports `createGithubOAuthHandler({ config, ddb, cognito, ssm, fetch, now, randomToken })` and lazy `handler`.
- Neither module may read env vars or instantiate AWS clients at import time.

### 2.5 `window.VAULT_CONFIG` (10 Exact Keys)

Generated by `infra/locals.tf` + `infra/frontend_upload.tf` as `window.VAULT_CONFIG = Object.freeze(<json>);` and output via `frontend_config_json`. Both `config.js` and `config.example.js` are excluded from the bulk `frontend_files` S3 upload (`infra/frontend_upload.tf`).

```json
{
  "region": "ap-south-1",
  "apiBaseUrl": "https://<api-id>.execute-api.ap-south-1.amazonaws.com",
  "cognitoDomain": "https://unoriginal-files-<account>.auth.ap-south-1.amazoncognito.com",
  "userPoolId": "ap-south-1_XXXX",
  "userPoolClientId": "<web-client-id>",
  "redirectUri": "https://<frontend-host>/callback.html",
  "logoutUri": "https://<frontend-host>/",
  "googleEnabled": false,
  "githubEnabled": true,
  "maxUploadBytes": 104857600
}
```

---

## 3. Implementation Pitfalls (Checklist for Gemini Helium)

1. **AWS provider version:** Keep `hashicorp/aws ~> 6.0` (`required_version = ">= 1.6"`). `~> 5.0` rejects `nodejs24.x`.
2. **No CloudFront ⇄ API GW cycle:** Never add `cors_configuration` on `aws_apigatewayv2_api` or attach API GW as a CloudFront origin.
3. **S3 HeadObject IAM:** `s3:HeadObject` does not exist; `s3:GetObject` authorizes it. Without `s3:ListBucket`, missing keys return `403`, so treat any `HeadObject` error as `409 not_uploaded`.
4. **Cognito SDK package:** Exact name is `@aws-sdk/client-cognito-identity-provider`.
5. **Presigned PUT checksums:** Instantiate `S3Client` with `{ requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED" }`.
6. **Strict CSP & DOM safety:** Zero inline `<script>` bodies, `<style>` tags, `style=`, `on*=`, `javascript:`, `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, `new Function`, string `setTimeout`, or `localStorage`. Use `sessionStorage` only for `vault.pkce` and `vault.session`.
7. **CloudFront TLS:** `TLSv1.2_2021` applies only with a custom domain + pre-existing `us-east-1` ACM cert; keep `check "custom_domain_pair"` in `infra/cloudfront.tf` and `check "google_oauth_pair"` in `infra/cognito.tf`.
8. **AWS Signer:** Profile name uses underscores only (`unoriginal_files_lambda`); artifacts bucket versioning must complete before uploading unsigned ZIPs; signing job uses `version_id`.
9. **Least-privilege logs:** Never attach `AWSLambdaBasicExecutionRole`. Grant `logs:CreateLogStream` and `logs:PutLogEvents` on `${log_group.arn}:*`.
10. **SNS + CloudWatch Alarms:** Do not attach `alias/aws/sns` KMS key to the SNS topic or CloudWatch alarms cannot publish to it.
11. **HTTP API v2 payload 2.0:** Cookies arrive in `event.cookies` and return via `cookies: []`; body may be base64 (`event.isBase64Encoded`); enforce the 8192-byte limit on decoded UTF-8 byte length.
12. **JWT 401 CORS gap:** API Gateway authorizer 401s omit Lambda CORS headers; frontend `api.js` checks token expiry (`expiresAt - 30000`) before calling.
13. **Deterministic ZIPs on Windows:** Use `backend/scripts/package.mjs` (forward slashes `/`, fixed DOS mtime `1980-01-01 00:00`, sorted entries) — never `Compress-Archive`.
14. **Node 24 test script (Phase 4 fix):** Keep `"test": "node --test"` in `backend/package.json` (not `node --test test/`, which fails on Node 24 Windows with `MODULE_NOT_FOUND`).
15. **Frontend upload exclusion (Phase 4 fix):** Exclude both `config.js` and `config.example.js` from `aws_s3_object.frontend_files`.
16. **OAuth callback state guard (Phase 4 fix):** Check `state.length === 0 || cookieState.length === 0` before calling `safeEqual` / `consumeOAuthState` so empty values never hit DynamoDB.
17. **Cognito schema immutability:** `custom:github_id` (String, mutable, 1..64) cannot be altered in-place without recreating the user pool.

---

## 4. Verification Commands & Acceptance Baseline

Run from repo root (`e:\projects\unoriginal-files`) in PowerShell:

```powershell
# 1. Offline backend unit & contract tests (C1-C13)
npm test --prefix backend

# 2. Deterministic Lambda ZIP packaging (A4)
npm run package --prefix backend

# 3. Automated 3-pillar & AGENTS.md security verifier (A1, A2, A4-A6, B1-B8, D1-D6)
node security-qa/verify-security.mjs

# 4. Dependency audit (A3 — requires network)
npm audit --prefix backend --audit-level=moderate

# 5. Terraform checks (when terraform CLI is installed; run after step 2)
terraform -chdir=infra init -backend=false
terraform -chdir=infra fmt -check -recursive
terraform -chdir=infra validate
```

**Verified Baseline (commit `7ecf976`):**
- `npm test --prefix backend` → **PASS** (14/14 tests across `vault-api.test.mjs` and `github-oauth.test.mjs`).
- `npm run package --prefix backend` → **PASS** (`vault-api.zip` & `github-oauth.zip`, 5,455,686 bytes, 5,364 entries, deterministic `sha256=574fc5107164f2026509606f660d3313c11dc7d35917313ecfb681d8a261d2a8`).
- `node security-qa/verify-security.mjs` → **PASS** (19/19 checks across A1, A2, A4–A6, B1–B8, D1–D6).
- `npm audit --prefix backend --audit-level=moderate` → **PASS** (0 vulnerabilities).
- Code Review → **APPROVED** (0 blockers, 0 warnings).
