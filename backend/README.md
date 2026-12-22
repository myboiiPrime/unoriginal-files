# Unoriginal Files Backend

Node.js 24 ESM Lambda handlers for the Secure File Vault API (`vault-api`) and GitHub OAuth broker (`github-oauth`).

## Layout

- `src/vault-api.mjs` — Exports `createVaultHandler(deps)` and lazy `handler` for `/health`, `OPTIONS /{proxy+}`, `/files*`, and `/shares*`.
- `src/github-oauth.mjs` — Exports `createGithubOAuthHandler(deps)` and lazy `handler` for `/auth/github/start`, `/auth/github/callback`, and `/auth/github/exchange`.
- `src/frontend-serve.mjs` — Exports `createFrontendServeHandler(deps)` and lazy `handler` serving the exact 13 static frontend assets from the private S3 frontend bucket with strict security headers (used when `enable_cloudfront = false`).
- `src/lib/` — Shared configuration, AWS client singletons, HTTP/CORS helpers, validation, crypto, DynamoDB repository, structured redacting logger, and error types.
- `scripts/package.mjs` — Dependency-free deterministic ZIP builder producing identical `dist/vault-api.zip`, `dist/github-oauth.zip`, and `dist/frontend-serve.zip` with forward-slash paths.

## Commands

Run from `backend/`:

```powershell
npm ci
npm audit --audit-level=moderate
npm test
npm run package
```

## Notes

- All six `@aws-sdk/*` dependencies are exact-pinned to the same version (`save-exact=true` in `.npmrc`).
- S3 presigned URLs are hard-capped at 60 seconds and use `requestChecksumCalculation: "WHEN_REQUIRED"` / `responseChecksumValidation: "WHEN_REQUIRED"` for browser PUT compatibility.
- Secrets (share tokens, OAuth state, OAuth exchange codes) are stored in DynamoDB only as SHA-256 hex digests.
- Refresh tokens are never stored or returned.
- Logs redact keys matching `/token|authorization|secret|password|url|code|cookie/i`.
