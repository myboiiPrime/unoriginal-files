# Architect — Decision Log, Verification Record & Open Items

- **Project:** Secure File Vault (`unoriginal-files`) · **Region:** `ap-south-1` · **Baseline Commit:** `7ecf976`
- **Companion Docs:** [architect-spec.md](architect-spec.md) · [architect-infrastructure-plan.md](architect-infrastructure-plan.md)

---

## 1. Architecture Decision Records (ADRs)

| ID | Decision | Rationale | Status & Reference |
|---|---|---|---|
| **D1** | Omit `cors_configuration` on `aws_apigatewayv2_api` and do not make API Gateway a CloudFront origin; handle CORS + `OPTIONS /{proxy+}` inside `vault-api` Lambda using `FRONTEND_URL`. | Breaks the CloudFront ⇄ API Gateway circular Terraform dependency while allowing CloudFront's Response Headers Policy CSP `connect-src` to lock onto the exact API endpoint. | **Final & Verified** (`infra/apigateway.tf`, `infra/cloudfront.tf`, `backend/src/lib/http.mjs`) |
| **D2** | Pin Terraform AWS provider to `hashicorp/aws ~> 6.0` (`required_version = ">= 1.6"`). | Client-side validation for Lambda runtime `nodejs24.x` was introduced in the 6.x provider line (`~> 5.0` fails `terraform validate`). | **Approved & Final** (Board #10, #11; `infra/versions.tf`) |
| **D3** | Frontend authenticates API calls with the Cognito **ID token** (`Authorization: Bearer <idToken>`); owner is `claims.sub`. | ID token carries `aud` (validated by API GW JWT authorizer against `[web, github_broker]`) and `email` (for UI display); `claims.sub` is immutable and checked in Lambda as defense in depth. | **Final & Verified** (`infra/apigateway.tf`, `backend/src/lib/http.mjs`, `frontend/js/api.js`) |
| **D4** | Store only SHA-256 hex digests for share tokens, OAuth states, and OAuth exchange codes in DynamoDB; never store or return refresh tokens. | Limits blast radius if DynamoDB items are read; ensures single-use OAuth codes (60s) and states (600s) cannot be replayed or stolen from storage. | **Final & Verified** (`backend/src/lib/crypto.mjs`, `backend/src/lib/repo.mjs`) |
| **D5** | Link GitHub OAuth users to Cognito by verified primary email + `custom:github_id`, using a dedicated `ALLOW_ADMIN_USER_PASSWORD_AUTH` broker client and rejecting mismatched existing users with `account_exists`. | Prevents account takeover of existing email/password or Google accounts while keeping Cognito as the single JWT issuer for API Gateway. | **Final & Verified** (`infra/cognito.tf`, `backend/src/github-oauth.mjs`) |
| **D6** | Support `TLSv1.2_2021` via optional `custom_domain_name` + pre-existing `us-east-1` `acm_certificate_arn`, falling back to `cloudfront_default_certificate = true` when unset. | Default `*.cloudfront.net` certificates ignore `minimum_protocol_version` in AWS; avoids creating cross-Region ACM resources inside Terraform (`AGENTS.md` single-Region rule). | **Final (Known AWS Limit)** (`infra/cloudfront.tf`, `infra/README.md`) |
| **D7** | Keep SNS topic `unoriginal-files-security-alerts` unencrypted (do not use `alias/aws/sns`). | CloudWatch Alarms cannot publish to an SNS topic encrypted with the AWS-managed `alias/aws/sns` key without a paid CMK; avoids alarm delivery failure and preserves `$0` hourly cost. | **Final & Verified** (Board #19; `infra/monitoring.tf`) |
| **D8** | Do not set `reserved_concurrent_executions` on Lambda functions. | New AWS projects/accounts often have low account concurrency limits that cause `terraform apply` to fail when reserving concurrency. | **Final & Verified** (`infra/lambda.tf`) |
| **D9** | Store frontend tokens in `sessionStorage` only (`vault.pkce`, `vault.session`), never `localStorage`; scrub callback URL immediately with `history.replaceState`. | Tab-scoped persistence reduces XSS/shared-machine exposure and prevents OAuth codes from lingering in browser history or referrer logs. | **Final & Verified** (`frontend/js/auth.js`, `frontend/js/callback.js`) |
| **D10** | Exact-pin all 6 `@aws-sdk/*` packages to `3.1194.0`, configure S3 `WHEN_REQUIRED` checksums, package deterministically with `scripts/package.mjs`, and enforce AWS Signer (`unoriginal_files_lambda`, `Enforce`). | Prevents browser presigned-PUT checksum breakage (SDK ≥ 3.729), avoids Windows backslash ZIP corruption, eliminates needless re-signing via deterministic hashes, and enforces Package-Side integrity. | **Final & Verified** (`backend/package.json`, `backend/src/lib/clients.mjs`, `backend/scripts/package.mjs`, `infra/lambda.tf`) |
| **D11** | Apply Phase 4 hardening fixes from Review (#19) & QA (#20): (a) `"test": "node --test"` in `backend/package.json`; (b) exclude `config.example.js` from S3 frontend upload; (c) add Terraform `check` blocks `google_oauth_pair` and `custom_domain_pair`; (d) reject empty `state`/`cookieState` before `safeEqual` in `github-oauth.mjs`. | Fixes Node 24 Windows `npm test` directory resolution bug, prevents placeholder file publication, catches misconfigured optional variable pairs at plan/apply time, and avoids unnecessary DynamoDB calls on empty OAuth state. | **Implemented & Verified** (Commit `7ecf976`, Board #23–#28) |
| **D12** | Add `enable_cloudfront` toggle (default `false`) with a dedicated, signed `frontend-serve` Lambda (`GET /`, `GET /{proxy+}`) serving the 13 allowlisted static frontend assets from the private S3 frontend bucket over API Gateway HTTP API v2 (HTTPS TLS 1.2+) with the exact same 7 security headers. | Unblocks live `ap-south-1` deployment immediately while AWS Support verification for CloudFront is delayed (>12h), keeps `$0` hourly cost and all 3 Security Pillars intact, requires zero frontend changes, and lets the user flip `enable_cloudfront = true` later with zero lock-in. | **Implemented & Verified** (Board #45–#49; [architect-cloudfront-fallback.md](architect-cloudfront-fallback.md)) |

---

## 2. Phase 1–4 Delivery & Verification Record

| Phase | Milestone | Commit / Board Ref | Outcome |
|---|---|---|---|
| **Phase 1** | Architecture & binding spec (`docs/SPEC.md`) | `5134aa5` / #10 | Complete; `hashicorp/aws ~> 6.0` approved (#11). |
| **Phase 2** | Parallel implementation: `infra/**` (`implementer-1`), `backend/**` (`implementer-2`), `frontend/**` (`implementer-3`) + real `npm install` / `npm audit` / packaging | `afb6df1` / #14–#16 | Complete; 0 `npm audit` vulnerabilities. |
| **Phase 3** | Parallel QA (`backend/test/**`, `security-qa/verify-security.mjs`) + Security Audit (`reviewer`) | #19, #20 | Reviewer **APPROVED** (0 blockers, 2 warnings, 3 suggestions); QA found Node 24 `npm test` script bug (`backend/package.json:10`). |
| **Phase 4** | Targeted fixes (#23, #24) + full QA re-run (#28) + Reviewer re-approval (#27) | `7ecf976` / #23–#28 | **ALL PASSED**: `npm test --prefix backend` (14/14), `npm run package --prefix backend` (deterministic SHA-256 `574fc510…a261d2a8`), `node security-qa/verify-security.mjs` (19/19), Reviewer **APPROVED** (0 blockers, 0 warnings). |
| **Roster Sync** | `architect-2` (`Gemini Neon (High)`) replaces quota-limited `architect` (`Claude Opus 5.5 (Medium)`) and consolidates `documents/architect-*.md` | #29–#30 | Synced and updated `documents/architect-*.md`. |
| **Phase 1 (Rollout)** | Pre-deploy hardening & packaging sync led by `architect-2` (`implementer-1`, `implementer-2`, `implementer-3` in parallel) | #32–#35 | Complete: `frontend/js/auth.js` UTF-8 JWT display decode, `infra/README.md` Step 0 Signer preflight & 3-bucket/versioned cleanup, root `README.md`, deterministic ZIPs verified (`sha256=574fc510…a261d2a8`). |
| **Phase 3 (Preflight & Apply #1)** | Terraform v1.17.3 + `hashicorp/aws v6.75.0` initialized, formatted, validated, planned (`82 to add, 0 to change, 0 to destroy`); AWS project `964990463590` confirmed `PAID`/`ACTIVE` (AWS Signer supported). | User session | Hit AWS new-project CloudFront verification hold (`403 AccessDenied`, RequestID `bec80756-8824-48ab-9f67-921b1ec29be5`). 48 resources deployed to `infra/terraform.tfstate`. After >12h with no AWS Support response, user requested an alternative plan. |
| **Phase 3B (CloudFront-Free Fallback)** | Designed ADR D12 (`enable_cloudfront = false` + `frontend-serve` Lambda) and led `implementer-1` (#46), `implementer-2` (#45), `reviewer` (#48), `qa-tester` (#49). | #44–#49 | **ALL PASSED & APPROVED**: `terraform fmt -check` & `validate` EXIT=0, `npm test` 19/19 (3 suites), 3 identical deterministic ZIPs (`sha256=7a720e00…e1d347`), `verify-security.mjs` 19/19, Reviewer **APPROVED** (0 blockers, 0 warnings). Ready to commit and run `terraform -chdir=infra apply`. |

---

## 3. Open Questions, Deployment Prerequisites & Deferred Polish

### Current Ready-to-Deploy Steps
1. **Commit & Apply (`enable_cloudfront = false`):** Run `terraform -chdir=infra plan` and `terraform -chdir=infra apply` — cleanly removes the 2 unused CloudFront OAC/headers resources from state and finishes deploying all Lambdas (signed via AWS Signer), API routes (`13` API + `GET /` & `GET /{proxy+}`), Cognito web client, vault CORS, generated `config.js`, and 8 CloudWatch alarms in `ap-south-1`.
2. **GitHub OAuth SSM secrets & callback registration:** After `terraform apply` succeeds, replace `"CHANGE_ME"` in `/unoriginal-files/github/client_id` (`String`) and `/unoriginal-files/github/client_secret` (`SecureString`), and register the `github_callback_url` output in the GitHub OAuth App.
3. **Optional later switch to CloudFront:** Once AWS Support eventually approves CloudFront verification, set `enable_cloudfront = true` in `infra/terraform.tfvars` and re-run `terraform -chdir=infra apply`.

### Optional Non-Blocking Polish Items
- **`.agents/skills/swarm-orchestration/SKILL.md`:** Update the Preferred Model table entry for `architect` from `Claude Opus 5.5 (Medium)` to `Gemini Neon (High)` if the coordinator wants the playbook table to mirror `.agents/agents/architect.md` permanently.
- *(Resolved in Rollout Phase 1 #33–#34: UTF-8 `TextDecoder` in `frontend/js/auth.js` and 3-bucket/versioned `artifacts` teardown in `infra/README.md`.)*
