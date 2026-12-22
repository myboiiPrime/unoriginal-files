# Architect — Phased Implementation & Rollout Plan

- **Lead:** `architect-2` (`Gemini Neon (High)`) — Planning, phase gating, and spec enforcement
- **Execution Roster:**
  - `implementer-1` (`Gemini Helium (Medium)`) — `infra/**`, root `.gitignore`
  - `implementer-2` (`Gemini Helium (Medium)`) — `backend/{package.json,package-lock.json,.npmrc,.gitignore,README.md}`, `backend/src/**`, `backend/scripts/**`
  - `implementer-3` (`Gemini Helium (Medium)`) — `frontend/**`
  - `qa-tester` (`Gemini Neon (Medium)`) — `backend/test/**`, `tests/**`, `security-qa/**`
  - `reviewer` (`Gemini Neon (Medium)`) — Read-only diff review & security audit
- **Binding Spec:** [architect-spec.md](architect-spec.md) · **Infra Map:** [architect-infrastructure-plan.md](architect-infrastructure-plan.md) · **Decisions:** [architect-decisions.md](architect-decisions.md)
- **Trigger:** Ready to kick off on the **next swarm call** (do not dispatch until signaled).

---

## 0. Current Baseline Audit (Commit `7ecf976`)

The core v1.0 codebase is already implemented and offline-verified:
- `infra/**` (16 files), `backend/**` (15 prod files + lockfile + deterministic ZIPs), `frontend/**` (13 files) — committed and **APPROVED** by `reviewer` (#27).
- Offline QA passing (#28): `npm test --prefix backend` (14/14), `npm run package --prefix backend` (deterministic SHA-256), `node security-qa/verify-security.mjs` (19/19), `npm audit --audit-level=moderate` (0 vulnerabilities).

**What remains to reach live production (covered by Phases 1–4 below):**
1. Close the 2 remaining non-blocking Phase 3 polish items (`frontend/js/auth.js` UTF-8 JWT display decode; `infra/README.md` multi-bucket teardown + AWS plan check) and verify fresh deterministic ZIPs.
2. Re-run the offline QA + security + review gate.
3. Run AWS project preflight (`ap-south-1`, `aws freetier get-account-plan-state` for AWS Signer), `terraform init`/`fmt`/`validate`/`plan`/`apply`, and wire GitHub OAuth SSM secrets + callback URL.
4. Execute live end-to-end smoke verification across CloudFront, Cognito PKCE, GitHub OAuth, presigned S3 upload/download, sharing, and cascading delete.

---

## 1. Phase Breakdown & Exit Gates

```mermaid
flowchart LR
  P1["Phase 1: Pre-Deploy Hardening (Parallel: impl-1, impl-2, impl-3)"]
  P2["Phase 2: Offline QA & Review Gate (Parallel: qa-tester, reviewer)"]
  P3["Phase 3: AWS Preflight, Terraform Apply & GitHub OAuth Wiring"]
  P4["Phase 4: Live E2E Smoke Verification & Sign-Off (qa-tester + reviewer)"]

  P1 --> P2 --> P3 --> P4
```

| Phase | Active Agents | Goal | Hard Exit Gate |
|---|---|---|---|
| **Phase 1** | `implementer-1`, `implementer-2`, `implementer-3` (parallel, disjoint paths) | Close deferred hardening/docs items & verify fresh deterministic Lambda ZIPs | Every implementer passes local syntax/static checks; zero cross-boundary edits |
| **Phase 2** | `qa-tester`, `reviewer` (parallel) | Verify zero regressions offline across all 3 Security Pillars & `AGENTS.md` | `npm test` 100% pass, `verify-security.mjs` 19/19 pass, `reviewer` **APPROVED** (0 blockers) |
| **Phase 3** | `implementer-1` + operator/coordinator | AWS project preflight (`ap-south-1`, Signer check), `terraform validate`/`plan`/`apply`, SSM GitHub OAuth secrets + GitHub App callback | Clean `terraform apply`, 12 outputs populated, SSM params set, `config.js` live on CloudFront |
| **Phase 4** | `qa-tester` + `reviewer` | Live E2E verification (headers, CORS, Cognito PKCE, GitHub OAuth, upload→complete→download→share→410→delete, logs/alarms) | All live smoke checks pass; zero secrets in CloudWatch logs; 6 alarms `OK` |

---

## 2. Ready-to-Dispatch Agent Briefs (Tailored for `Gemini Helium (Medium)`)

### Phase 1A — `@implementer-1` (`infra/**`)
- **Owned files ONLY:** `infra/README.md` (and any `infra/*.tf` formatting fixes if `terraform fmt` flags them). Must NOT touch `backend/**`, `frontend/**`, `backend/test/**`, `security-qa/**`, or `documents/**`. Do NOT run `git commit`.
- **Tasks:**
  1. Update `infra/README.md` Deploy Runbook to add a **Step 0 (Preflight)** checking the project's AWS plan for AWS Signer support:
     ```powershell
     aws freetier get-account-plan-state --profile unoriginal-files --region ap-south-1
     ```
  2. Update `infra/README.md` **Cleanup** section so operators know how to empty **all 3 buckets** before `terraform destroy` (specifically noting that `artifacts` has S3 versioning enabled and requires deleting object versions + delete markers if any remain outside Terraform state, alongside `vault` and `frontend`).
  3. If `terraform` CLI is installed on PATH, run `terraform -chdir=infra fmt -check -recursive`; otherwise run brace/paren/bracket balance check across `infra/*.tf`.
- **Done criteria:** Post `@architect-2 [done]` with exact diff summary and check results.

### Phase 1B — `@implementer-2` (`backend/**` prod only)
- **Owned files ONLY:** `backend/{package.json,package-lock.json,.npmrc,.gitignore,README.md}`, `backend/src/**`, `backend/scripts/**`. Must NOT touch `backend/test/**`, `infra/**`, `frontend/**`, `security-qa/**`, or `documents/**`. Do NOT run `git commit`.
- **Tasks:**
  1. Verify all 11 `.mjs` files under `backend/src/**` and `backend/scripts/**` pass `node --check`.
  2. Run `npm run package --prefix backend` twice and verify `backend/dist/vault-api.zip` and `backend/dist/github-oauth.zip` exist and produce identical SHA-256 hashes (proving deterministic packaging after commit `7ecf976`).
  3. Confirm `backend/package.json` keeps exact-pinned `3.1194.0` across all 6 `@aws-sdk/*` dependencies, zero `devDependencies`, and `"test": "node --test"`.
- **Done criteria:** Post `@architect-2 [done]` with exact SHA-256, entry count, byte size, and `node --check` results.

### Phase 1C — `@implementer-3` (`frontend/**`)
- **Owned files ONLY:** `frontend/js/auth.js` (and `frontend/**` only if needed). Must NOT touch `infra/**`, `backend/**`, `security-qa/**`, or `documents/**`. Do NOT run `git commit`.
- **Tasks:**
  1. In `frontend/js/auth.js` (`decodeJwtEmailForDisplay`, lines 35–49), replace `JSON.parse(atob(padded))` with UTF-8-safe decoding so internationalized email addresses do not garble:
     ```js
     const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
     const payload = JSON.parse(new TextDecoder().decode(bytes));
     ```
  2. Preserve strict CSP rules: zero inline scripts/styles/handlers, zero `innerHTML`/`localStorage`, `sessionStorage` keys strictly `vault.pkce` and `vault.session`, exact 10-key `window.VAULT_CONFIG`.
  3. Run `node --check` on all `.js` files in `frontend/` and re-run a static scan confirming zero forbidden sinks.
- **Done criteria:** Post `@architect-2 [done]` with changed lines and self-check results.

---

### Phase 2 — Offline Verification & Security Gate (After all Phase 1 `[done]`)

#### `@qa-tester`
- **Owned files ONLY:** `backend/test/**`, `tests/**`, `security-qa/**`. Must NOT edit production code.
- **Tasks:**
  1. Run and report exact outputs for:
     - `npm test --prefix backend`
     - `npm run package --prefix backend`
     - `node security-qa/verify-security.mjs`
  2. Verify `frontend/js/auth.js` UTF-8 JWT payload decoding works on non-ASCII email payloads (e.g., via a small Node check or verifier assertion in `security-qa/verify-security.mjs`).
- **Done criteria:** Post `@architect-2 [done]` with exact commands and pass/fail counts.

#### `@reviewer`
- **Read-only audit ONLY.** Must NOT edit files or run destructive commands.
- **Tasks:**
  1. Inspect Phase 1 `git diff` across `infra/README.md`, `frontend/js/auth.js`, and any touched files against `documents/architect-spec.md` and `AGENTS.md`.
  2. Confirm zero regressions on all 3 Security Pillars, file ownership boundaries, and `$0` hourly cost constraints.
- **Done criteria:** Post `@architect-2 [done]` with **Critical / Blocker**, **Warning**, **Suggestion**, and **APPROVED** verdict.

---

### Phase 3 — AWS Preflight, Terraform Apply & GitHub OAuth Wiring (After Phase 2 APPROVED)

1. **AWS & Tooling Preflight (in `ap-south-1`, profile `unoriginal-files`):**
   - `terraform version` (`>= 1.6`)
   - `aws sts get-caller-identity --profile unoriginal-files --region ap-south-1`
   - `aws freetier get-account-plan-state --profile unoriginal-files --region ap-south-1` → verify AWS Signer is available on the active Free/Paid plan (if not, pause and ask user before activating advanced features).
2. **Terraform Plan & Apply:**
   - `terraform -chdir=infra init`
   - `terraform -chdir=infra fmt -check -recursive`
   - `terraform -chdir=infra validate`
   - `terraform -chdir=infra plan -out=tfplan` → review plan for zero forbidden/paid-hourly resources and zero cycles.
   - `terraform -chdir=infra apply tfplan` (after user confirmation).
3. **GitHub OAuth Wiring:**
   - Store real GitHub OAuth App credentials in SSM Parameter Store:
     - `/unoriginal-files/github/client_id` (`String`)
     - `/unoriginal-files/github/client_secret` (`SecureString`)
   - Register Terraform output `github_callback_url` in the GitHub OAuth App settings.
   - Optional: confirm SNS alert email subscription if `alert_email` was set.

---

### Phase 4 — Live E2E Smoke Verification Checklist (After Phase 3 Apply)

| # | Check | Expected Result |
|---|---|---|
| E2E-1 | `curl -I <frontend_url>` (HTTP + HTTPS) | HTTP→HTTPS redirect; response includes HSTS, strict CSP (`connect-src` with exact API/Cognito/vault hosts), `X-Frame-Options: DENY`, `nosniff`, `Permissions-Policy`, `COOP` |
| E2E-2 | `GET <api_base_url>/health` & `OPTIONS <api_base_url>/files` | `200 {"status":"ok"}` with exact `Access-Control-Allow-Origin: <frontend_url>`; preflight `204` |
| E2E-3 | Unauthenticated `GET <api_base_url>/files` | `401` from API GW Cognito JWT authorizer |
| E2E-4 | Sign in with **Cognito PKCE** (email/password) | Redirects to `/callback.html`, URL scrubbed, session saved in `sessionStorage` only |
| E2E-5 | Sign in with **GitHub OAuth** | `/auth/github/start` → GitHub → `/auth/github/callback` (`__Host-gh_state` cleared) → `#github_code=` → `/auth/github/exchange` → valid Cognito session (no tokens in URL) |
| E2E-6 | Upload → Complete → List → Download | `POST /files/upload-url` → direct S3 PUT → `POST /files/{id}/complete` (`200 ACTIVE`) → appears in `GET /files` → `GET /files/{id}/download-url` downloads as `attachment` |
| E2E-7 | Share Link + Exhaustion | `POST /files/{id}/share` (`maxDownloads: 1`) → open `share.html#t=...` unauthenticated → 1st download succeeds (`200`), 2nd attempt returns `410 gone` |
| E2E-8 | Cascading Delete | `DELETE /files/{id}` (`204`) → S3 object deleted, file removed from `GET /files`, existing share returns `404` |
| E2E-9 | Observability & Secret Hygiene | CloudWatch logs for `vault-api`, `github-oauth`, and API GW contain zero JWTs/presigned URLs/codes/secrets; all 6 CloudWatch alarms in `OK` state |
| E2E-10 | Post-Deploy Cleanup Decision (`AGENTS.md`) | Ask user whether to keep the live deployed resources or run cleanup/`terraform destroy` to avoid ongoing storage/usage costs |
