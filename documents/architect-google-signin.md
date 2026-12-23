# Architect — Google Sign-In Readiness Audit & Setup Plan

- **Author:** `architect-2` (`Gemini Neon (High)`)
- **Baseline:** Commit `edb2b5b` · Live CloudFront `https://d33xeyhfe7hgdr.cloudfront.net` (`ERI1AL6LW71I5`) · Region `ap-south-1`
- **Verdict:** **0 code or Terraform changes required.** End-to-end Google Sign-In is already wired across Terraform, Cognito, CloudFront CSP, frontend PKCE, and backend JWT auth.

---

## 1. End-to-End Wiring Audit

| Layer | Files Audited | Status | Findings |
|---|---|---|---|
| **Terraform / Cognito** | `infra/cognito.tf`, `infra/variables.tf`, `infra/locals.tf` | **READY** | `check "google_oauth_pair"` enforces both `google_client_id` and `google_client_secret` are set together. `aws_cognito_identity_provider.google` (`count = local.google_enabled ? 1 : 0`) sets `provider_name = "Google"`, `provider_type = "Google"`, `authorize_scopes = "openid email profile"`, and `attribute_mapping = { email = "email", username = "sub" }`. `aws_cognito_user_pool_client.web` appends `"Google"` to `supported_identity_providers` and declares `depends_on = [aws_cognito_identity_provider.google]` so creation ordering is guaranteed. |
| **CloudFront CSP & `config.js`** | `infra/cloudfront.tf`, `infra/frontend_upload.tf` | **READY** | **No CSP changes needed:** Google login uses top-level browser redirects (`window.location.assign`) through Cognito Hosted UI → Google → Cognito `/oauth2/idpresponse` → `/callback.html`; the browser `fetch` token exchange hits `${cognitoDomain}/oauth2/token`, which is already in `connect-src`. `config.js` automatically flips `googleEnabled: true` via `local.frontend_config` with `Cache-Control: no-cache` (invalidate `/config.js` on CloudFront `ERI1AL6LW71I5` right after `apply` so edge PoPs serve it immediately). |
| **Frontend PKCE** | `frontend/index.html`, `frontend/js/{auth,app,callback}.js` | **READY** | `#login-google-btn` ("Continue with Google") unhides automatically when `cfg.googleEnabled === true` (`app.js:343-345`) and calls `startPkceLogin("Google")` (`auth.js:107-134`), sending `identity_provider=Google` with `S256` PKCE + 32-byte `state` in `sessionStorage["vault.pkce"]`. `callback.js` immediately scrubs URL query/hash via `history.replaceState`, handles `?error=` cancellations, validates `state`, exchanges the authorization code at `${cognitoDomain}/oauth2/token`, stores `{ idToken, accessToken, expiresAt, email }` in `sessionStorage["vault.session"]` (no refresh tokens), and redirects to `/`. |
| **Backend & JWT Auth** | `infra/apigateway.tf`, `backend/src/vault-api.mjs`, `backend/src/github-oauth.mjs` | **READY** | Google-federated users receive a standard Cognito ID token from `ap-south-1_48i23mmz0` with `aud = 288o0unbm0hujul7mou98r0cc6` (accepted by API GW JWT authorizer), `email`, and a unique Cognito `sub`. `vault-api.mjs` scopes DynamoDB (`USER#<sub>`) and S3 (`uploads/<sub>/<fileId>`) identically to Email/Password and GitHub users. |

### Edge Cases & Operational Notes (No Blockers)
1. **Separate Vaults per Sign-In Provider (Intentional Security Isolation):**
   - Cognito creates Google-federated users as external accounts (`Username: Google_<google_id>`) with their own Cognito `sub`.
   - Signing in with **Google** using `alice@gmail.com` creates a separate vault from signing in with **Email/Password** or **GitHub** using `alice@gmail.com` (files are not shared across providers, and there is zero account-takeover risk).
   - Because Google usernames are `Google_<id>` (not `email`), `github-oauth.mjs` (`AdminGetUser({ Username: email })`) will not collide with Google-only users.
2. **Optional `email_verified` Attribute Mapping:**
   - Current `attribute_mapping = { email = "email", username = "sub" }` is sufficient for `vault-api` (uses `claims.sub`) and UI email display (`claims.email`). Mapping `email_verified = "email_verified"` is unnecessary unless future features check `claims.email_verified` on federated users.
3. **Google Cloud OAuth Consent Screen "Testing" Mode:**
   - New Google Cloud OAuth apps default to **Testing** mode — only explicitly added **Test users** can sign in until you click **Publish App** (standard `openid`, `email`, `profile` scopes are non-sensitive and do not require Google verification review).
4. **Provider Defaults Drift Note (`hashicorp/aws v6`):**
   - Cognito auto-populates standard Google OIDC endpoints inside `provider_details`. If a future `terraform plan` ever shows benign drift on computed Google URLs, we can optionally add `lifecycle { ignore_changes = [...] }` then — not needed today.
5. **Re-Disabling Google Later:**
   - If you ever set `google_client_id = ""` again, Cognito rejects deleting the IdP while the web client still lists `"Google"`; remove `"Google"` from the client first or update in two applies.

---

## 2. User Setup Checklist — Google Cloud Console

1. Open [Google Cloud Console → APIs & Services → Credentials](https://console.cloud.google.com/apis/credentials) (create/select a project).
2. **Configure OAuth consent screen** (*Google Auth Platform → Branding / Audience*):
   - **User Type / Audience:** **External**
   - **App name:** `Secure File Vault` (or preferred name)
   - **User support email / Developer contact email:** your email
   - **Authorized domains:** *(leave blank for default `amazoncognito.com` / `cloudfront.net`, or add your custom domain later; Cognito's redirect URI is accepted directly on the OAuth client)*
   - **Scopes:** `openid`, `.../auth/userinfo.email`, `.../auth/userinfo.profile`
   - **Test users (if staying in Testing mode):** add your Google email address (or click **Publish App** for general sign-in — no verification required for basic profile/email scopes).
3. **Create OAuth Client ID** (*Credentials → + Create Credentials → OAuth client ID*):
   - **Application type:** **Web application**
   - **Name:** `unoriginal-files-cognito`
   - **Authorized JavaScript origins:**
     - `https://d33xeyhfe7hgdr.cloudfront.net`
     - `https://unoriginal-files-964990463590.auth.ap-south-1.amazoncognito.com`
   - **Authorized redirect URIs (EXACT — must end with `/oauth2/idpresponse`):**
     - `https://unoriginal-files-964990463590.auth.ap-south-1.amazoncognito.com/oauth2/idpresponse`
4. Copy the generated **Client ID** (`*.apps.googleusercontent.com`) and **Client Secret** (`GOCSPX-...`).

---

## 3. Safe Apply & Live Verification Plan

### Step 1: Supply Secrets Without Committing to Git
Use **either** gitignored `infra/terraform.tfvars` (confirmed ignored by root `.gitignore`) **or** session environment variables:

**Option A — `infra/terraform.tfvars` (persists locally across future `terraform apply` runs, gitignored):**
```hcl
enable_cloudfront    = true
google_client_id     = "<GOOGLE_CLIENT_ID>"
google_client_secret = "<GOOGLE_CLIENT_SECRET>"
```

**Option B — PowerShell session env vars (nothing written to disk except gitignored `terraform.tfstate`):**
```powershell
$env:TF_VAR_google_client_id = "<GOOGLE_CLIENT_ID>"
$env:TF_VAR_google_client_secret = "<GOOGLE_CLIENT_SECRET>"
```

*(Never commit `infra/terraform.tfvars` or `infra/terraform.tfstate*`; confirm `git status` stays clean.)*

### Step 2: Plan, Apply & Invalidate `/config.js`
```powershell
terraform -chdir=infra plan -out=tfplan
```
Expected plan: **`1 to add, 2 to change, 0 to destroy`**:
- `+ aws_cognito_identity_provider.google[0]`
- `~ aws_cognito_user_pool_client.web` (`supported_identity_providers = ["COGNITO", "Google"]`)
- `~ aws_s3_object.config_js` (`googleEnabled: true`)

Apply and invalidate CloudFront cache:
```powershell
terraform -chdir=infra apply tfplan
Remove-Item infra\tfplan
aws cloudfront create-invalidation --distribution-id ERI1AL6LW71I5 --paths "/config.js" --profile unoriginal-files
```

### Step 3: Live Verification Checklist
1. **Verify live config:** `curl -s https://d33xeyhfe7hgdr.cloudfront.net/config.js` → confirms `"googleEnabled":true`.
2. **Verify login UI:** Open `https://d33xeyhfe7hgdr.cloudfront.net` (hard refresh `Ctrl+Shift+R`) → confirm **Continue with Google** button is visible alongside Email and GitHub.
3. **Verify Google OAuth PKCE flow:**
   - Click **Continue with Google** → redirects to Google account chooser → returns to `/callback.html` (URL immediately scrubbed) → lands signed in at `/` showing your Google email in the header.
   - Verify DevTools → Application → Session Storage contains `vault.session` (no refresh token) and Local Storage is empty.
4. **Verify vault operations as Google user:** Upload a small test file → confirm `complete` + listed in table → download (`attachment`) → create short share link (`/s#<16-char>`) → delete file.
5. **Verify cancel flow & existing auth:** Cancel Google consent once → confirm `/callback.html` shows friendly cancellation message (`Sign-in was cancelled or denied. Please try again.`). Confirm GitHub and Email/Password sign-in remain unaffected.
6. **Verify logs & alarms:** Zero tokens/secrets in CloudWatch logs; all 6 CloudWatch alarms remain `OK`.
