# Secure File Vault (`unoriginal-files`)

A serverless, zero-hourly-cost secure file vault deployed exclusively in **`ap-south-1`** using AWS profile **`unoriginal-files`**.

## Overview

- **Region & Cost:** Single-Region (`ap-south-1`), `$0` hourly idle cost (no EC2, RDS, NAT Gateway, ALB/NLB, VPC endpoints, or Lambda@Edge).
- **Authentication:** Amazon Cognito Hosted UI with PKCE (`S256`), optional Google Sign-In, and a GitHub OAuth broker (`__Host-gh_state` cookie + one-time 60s `#github_code=` exchange).
- **File Transfers:** Direct browser-to-S3 uploads and downloads via **60-second hard-capped presigned URLs**, verified server-side on completion (`HeadObject` size check).
- **Share Links:** Time- and download-count-limited public share links with SHA-256-hashed tokens in DynamoDB and atomic download-count enforcement.

## 3 Security Pillars

1. **User-Side:** CloudFront HTTPS-only delivery with a strict Response Headers Policy (HSTS `63072000`, `DENY`, `nosniff`, `no-referrer`, strict CSP, `Permissions-Policy`, `COOP`); static frontend with zero inline scripts/styles/handlers, zero `innerHTML`/`localStorage`, and `sessionStorage`-only tokens (no refresh tokens).
2. **Server-Side:** Cognito JWT authorizer on all `/files*` routes; separate least-privilege IAM roles per Lambda (`aws:SourceAccount` trust, zero `*` wildcards, no `s3:HeadObject`); private S3 buckets (BPA 4×true, OAC, HTTPS-only Deny, strict CORS); DynamoDB `PAY_PER_REQUEST` with TTL and PITR; 6 CloudWatch alarms routed to SNS.
3. **Package-Side:** Minimal `@aws-sdk/*` dependencies pinned to exact versions with `package-lock.json` and 0 audit vulnerabilities; deterministic forward-slash ZIP packaging; AWS Signer code signing (`AWSLambda-SHA384-ECDSA`, `Enforce`) on both Lambdas.

## Local Verification

```powershell
npm test --prefix backend
npm run package --prefix backend
node security-qa/verify-security.mjs
```

## Documentation

- [Infrastructure & Deploy Runbook](infra/README.md)
- [Backend Guide](backend/README.md)
- [Architecture & Infrastructure Plan](documents/architect-infrastructure-plan.md)
