#!/usr/bin/env node
/**
 * Automated 3-Pillar & AGENTS.md Verification Suite (§5 A1-A6, B1-B8, D1-D6)
 * Zero external dependencies. Node.js 24+.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const results = [];

function check(id, title, fn) {
  try {
    fn();
    results.push({ id, title, pass: true, detail: "OK" });
    console.log(`[PASS] ${id}: ${title}`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    results.push({ id, title, pass: false, detail });
    console.error(`[FAIL] ${id}: ${title}\n       -> ${detail}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function walkFiles(relDir, predicate = () => true) {
  const base = path.join(ROOT, relDir);
  if (!fs.existsSync(base)) return [];
  const out = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const rel = path.relative(ROOT, full).replace(/\\/g, "/");
        if (predicate(rel)) out.push(rel);
      }
    }
  }
  walk(base);
  return out.sort();
}

function sha256File(absPath) {
  return crypto.createHash("sha256").update(fs.readFileSync(absPath)).digest("hex");
}

/**
 * Parse ZIP Central Directory to list all entry file names (pure JS, no external tools).
 */
function listZipEntries(absPath) {
  const buf = fs.readFileSync(absPath);
  // Find End of Central Directory (0x06054b50) scanning backwards from end
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert(eocdOffset !== -1, `Invalid ZIP (missing EOCD): ${absPath}`);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  const names = [];
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    assert(buf.readUInt32LE(pos) === 0x02014b50, `Invalid central directory header at ${pos}`);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    names.push(name);
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

function stripHclComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)(#|\/\/).*$/gm, "$1");
}

// ============================================================================
// SECTION A: Package-side
// ============================================================================

const EXPECTED_SDK_DEPS = [
  "@aws-sdk/client-cognito-identity-provider",
  "@aws-sdk/client-dynamodb",
  "@aws-sdk/client-s3",
  "@aws-sdk/client-ssm",
  "@aws-sdk/lib-dynamodb",
  "@aws-sdk/s3-request-presigner",
].sort();

check("A1", "backend/package.json exact-pinned 6 @aws-sdk deps, identical version, no devDependencies", () => {
  const pkg = JSON.parse(readText("backend/package.json"));
  assert(pkg.type === "module", `Expected "type": "module", got ${pkg.type}`);
  assert(!pkg.devDependencies || Object.keys(pkg.devDependencies).length === 0, "devDependencies must be absent/empty");
  const depNames = Object.keys(pkg.dependencies ?? {}).sort();
  assert(
    JSON.stringify(depNames) === JSON.stringify(EXPECTED_SDK_DEPS),
    `Dependencies mismatch. Got: ${depNames.join(", ")}`
  );
  const versions = new Set(Object.values(pkg.dependencies));
  assert(versions.size === 1, `All 6 @aws-sdk/* deps must share one exact version, got: ${[...versions].join(", ")}`);
  const [ver] = versions;
  assert(/^\d+\.\d+\.\d+$/.test(ver), `Version must be exact semver (no ^ or ~), got: ${ver}`);
});

check("A2", "backend/package-lock.json exists, lockfileVersion >= 3, root deps match package.json", () => {
  const pkg = JSON.parse(readText("backend/package.json"));
  const lock = JSON.parse(readText("backend/package-lock.json"));
  assert(Number(lock.lockfileVersion) >= 3, `Expected lockfileVersion >= 3, got ${lock.lockfileVersion}`);
  const rootDeps = lock.packages?.[""]?.dependencies ?? {};
  assert(
    JSON.stringify(rootDeps) === JSON.stringify(pkg.dependencies),
    "package-lock.json packages[''].dependencies does not match package.json dependencies"
  );
});

check("A4", "Deterministic ZIP packaging (all 3 zips), required entries, zero backslashes", () => {
  const pkgScript = path.join(ROOT, "backend", "scripts", "package.mjs");
  const zipPaths = [
    path.join(ROOT, "backend", "dist", "vault-api.zip"),
    path.join(ROOT, "backend", "dist", "github-oauth.zip"),
    path.join(ROOT, "backend", "dist", "frontend-serve.zip"),
  ];

  // Run 1
  execFileSync(process.execPath, [pkgScript], { cwd: path.join(ROOT, "backend"), stdio: "pipe" });
  const hashes1 = zipPaths.map((p) => {
    assert(fs.existsSync(p), `Missing ${path.relative(ROOT, p)}`);
    return sha256File(p);
  });

  // Run 2 (determinism)
  execFileSync(process.execPath, [pkgScript], { cwd: path.join(ROOT, "backend"), stdio: "pipe" });
  const hashes2 = zipPaths.map((p) => sha256File(p));

  for (let i = 0; i < zipPaths.length; i++) {
    assert(
      hashes1[i] === hashes2[i],
      `${path.basename(zipPaths[i])} is non-deterministic: ${hashes1[i]} !== ${hashes2[i]}`
    );
  }
  assert(
    new Set(hashes2).size === 1,
    `All 3 zips must have identical SHA-256, got: ${hashes2.join(", ")}`
  );

  for (const zipPath of zipPaths) {
    const entries = listZipEntries(zipPath);
    const badSlash = entries.filter((e) => e.includes("\\"));
    assert(badSlash.length === 0, `ZIP ${path.basename(zipPath)} contains backslash entries: ${badSlash.slice(0, 5).join(", ")}`);
    const entrySet = new Set(entries);
    for (const req of [
      "package.json",
      "src/vault-api.mjs",
      "src/github-oauth.mjs",
      "src/frontend-serve.mjs",
      "node_modules/@aws-sdk/client-s3/package.json",
    ]) {
      assert(entrySet.has(req), `ZIP ${path.basename(zipPath)} missing required entry: ${req}`);
    }
  }
});

check("A5", "node --check passes on all backend .mjs and frontend .js files", () => {
  const files = [
    ...walkFiles("backend/src", (f) => f.endsWith(".mjs")),
    ...walkFiles("backend/scripts", (f) => f.endsWith(".mjs")),
    ...walkFiles("frontend/js", (f) => f.endsWith(".js")),
    "frontend/config.js",
  ];
  assert(files.length > 0, "No JS/MJS files found");
  for (const rel of files) {
    execFileSync(process.execPath, ["--check", path.join(ROOT, rel)], { stdio: "pipe" });
  }
});

check("A6", "AWS Signer Enforce code signing config & both Lambdas deploy from signed_object", () => {
  const lambdaTf = stripHclComments(readText("infra/lambda.tf"));
  assert(/resource\s+"aws_signer_signing_profile"/.test(lambdaTf), "Missing aws_signer_signing_profile");
  assert(/name\s*=\s*"unoriginal_files_lambda"/.test(lambdaTf), "Signer profile name must be unoriginal_files_lambda");
  assert(/platform_id\s*=\s*"AWSLambda-SHA384-ECDSA"/.test(lambdaTf), "Missing AWSLambda-SHA384-ECDSA platform_id");
  assert(/untrusted_artifact_on_deployment\s*=\s*"Enforce"/.test(lambdaTf), "Code signing must Enforce");
  assert(!/\bfilename\s*=/.test(lambdaTf), "aws_lambda_function must not deploy via local filename =");
  const signedRefs = lambdaTf.match(/signed_object\[0\]\.s3\[0\]/g) ?? [];
  assert(signedRefs.length >= 2, "Lambdas must deploy from aws_signer_signing_job signed_object");
  assert(/code_signing_config_arn\s*=/.test(lambdaTf), "Missing code_signing_config_arn on Lambda");
});

// ============================================================================
// SECTION B: Server-side (infra/*.tf)
// ============================================================================

const tfFiles = walkFiles("infra", (f) => f.endsWith(".tf"));
const allTfRaw = tfFiles.map((f) => ({ file: f, content: readText(f), clean: stripHclComments(readText(f)) }));

check("B1", "API Gateway has exact 13 API routes (6 JWT /files*, 7 NONE) + 2 conditional static routes (GET /, GET /{proxy+})", () => {
  const apiTf = stripHclComments(readText("infra/apigateway.tf"));
  const expectedJwt = [
    "POST /files/upload-url",
    "POST /files/{fileId}/complete",
    "GET /files",
    "GET /files/{fileId}/download-url",
    "DELETE /files/{fileId}",
    "POST /files/{fileId}/share",
  ];
  const expectedNone = [
    "GET /health",
    "OPTIONS /{proxy+}",
    "GET /shares/{shareToken}",
    "POST /shares/{shareToken}/download",
    "GET /auth/github/start",
    "GET /auth/github/callback",
    "POST /auth/github/exchange",
  ];
  const expectedConditionalStatic = ["GET /", "GET /{proxy+}"];
  for (const r of expectedJwt) {
    assert(apiTf.includes(`"${r}"`), `Missing JWT route: ${r}`);
    const blockRe = new RegExp(`"${r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\s*=\\s*\\{[^}]*auth\\s*=\\s*"JWT"[^}]*\\}`, "s");
    assert(blockRe.test(apiTf), `Route "${r}" must have auth = "JWT"`);
  }
  for (const r of expectedNone) {
    assert(apiTf.includes(`"${r}"`), `Missing NONE route: ${r}`);
    const blockRe = new RegExp(`"${r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\s*=\\s*\\{[^}]*auth\\s*=\\s*"NONE"[^}]*\\}`, "s");
    assert(blockRe.test(apiTf), `Route "${r}" must have auth = "NONE"`);
  }
  for (const r of expectedConditionalStatic) {
    assert(apiTf.includes(`"${r}"`), `Missing conditional static route: ${r}`);
    const blockRe = new RegExp(`"${r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\s*=\\s*\\{[^}]*integration_key\\s*=\\s*"frontend-serve"[^}]*auth\\s*=\\s*"NONE"[^}]*\\}`, "s");
    assert(blockRe.test(apiTf), `Conditional static route "${r}" must route to frontend-serve with auth = "NONE"`);
  }
  assert(
    /authorization_type\s*=\s*each\.value\.auth/.test(apiTf) ||
      (/authorization_type\s*=\s*"JWT"/.test(apiTf) && /authorization_type\s*=\s*"NONE"/.test(apiTf)),
    "aws_apigatewayv2_route must wire authorization_type from JWT/NONE"
  );
  // Ensure exact count matches 15 (13 core API + 2 conditional frontend-serve routes)
  const routeKeyMatches = apiTf.match(/"(GET|POST|DELETE|OPTIONS)\s+\/[^"]*"/g) ?? [];
  const uniqueRoutes = new Set(routeKeyMatches.map((s) => s.slice(1, -1)));
  assert(uniqueRoutes.size === 15, `Expected exactly 15 routes (13 API + 2 conditional static), found ${uniqueRoutes.size}: ${[...uniqueRoutes].join(", ")}`);
});

check("B2", "IAM least privilege: 3 distinct roles (vault-api, github-oauth, frontend-serve), zero * wildcards, no s3:HeadObject, no AWSLambdaBasicExecutionRole", () => {
  const iamTf = stripHclComments(readText("infra/iam.tf"));
  const roles = iamTf.match(/resource\s+"aws_iam_role"\s+"[^"]+"/g) ?? [];
  assert(roles.length === 3, `Expected 3 distinct aws_iam_role resources (vault_api, github_oauth, frontend_serve), found ${roles.length}`);
  assert(iamTf.includes('resource "aws_iam_role" "vault_api"'), "Missing vault_api IAM role");
  assert(iamTf.includes('resource "aws_iam_role" "github_oauth"'), "Missing github_oauth IAM role");
  assert(iamTf.includes('resource "aws_iam_role" "frontend_serve"'), "Missing frontend_serve IAM role");
  assert(!iamTf.includes("s3:HeadObject"), "s3:HeadObject does not exist in IAM");
  assert(!iamTf.includes("AWSLambdaBasicExecutionRole"), "Must not attach AWSLambdaBasicExecutionRole");
  // Check for "*" as action or bare "*" resource
  assert(!/actions\s*=\s*\[[^\]]*"\*"[^\]]*\]/s.test(iamTf), "Wildcard '*' action found in infra/iam.tf");
  assert(!/actions\s*=\s*\[[^\]]*"[a-z0-9-]+:\*"[^\]]*\]/s.test(iamTf), "Service wildcard action (svc:*) found in infra/iam.tf");
  assert(!/resources\s*=\s*\[[^\]]*"\*"[^\]]*\]/s.test(iamTf), "Bare '*' resource found in infra/iam.tf");
  assert(/aws:SourceAccount/.test(iamTf), "Lambda trust policy should include aws:SourceAccount condition");
});

check("B3", "All 3 S3 buckets have BPA 4x true, SecureTransport deny, AES256 SSE, OAC + AWS:SourceArn, Vault CORS PUT/GET", () => {
  const s3Tf = stripHclComments(readText("infra/s3.tf"));
  const buckets = s3Tf.match(/resource\s+"aws_s3_bucket"\s+"[^"]+"/g) ?? [];
  assert(buckets.length === 3, `Expected 3 S3 buckets, found ${buckets.length}`);
  const bpaCount = (s3Tf.match(/block_public_acls\s*=\s*true/g) ?? []).length;
  const ignoreCount = (s3Tf.match(/ignore_public_acls\s*=\s*true/g) ?? []).length;
  const policyCount = (s3Tf.match(/block_public_policy\s*=\s*true/g) ?? []).length;
  const restrictCount = (s3Tf.match(/restrict_public_buckets\s*=\s*true/g) ?? []).length;
  assert(bpaCount >= 3 && ignoreCount >= 3 && policyCount >= 3 && restrictCount >= 3, "Not all 3 buckets have all 4 BPA flags = true");
  assert((s3Tf.match(/aws:SecureTransport/g) ?? []).length >= 3, "Not all 3 buckets deny aws:SecureTransport = false");
  assert((s3Tf.match(/sse_algorithm\s*=\s*"AES256"/g) ?? []).length >= 3, "Not all 3 buckets configure AES256 SSE");
  assert(s3Tf.includes("cloudfront.amazonaws.com") && s3Tf.includes("AWS:SourceArn"), "Frontend bucket must allow CloudFront OAC with AWS:SourceArn");
  assert(s3Tf.includes("allowed_origins = [local.frontend_url]") || /allowed_origins\s*=\s*\[\s*local\.frontend_url\s*\]/.test(s3Tf), "Vault CORS must allow only local.frontend_url");
  assert(/allowed_methods\s*=\s*\[\s*"PUT"\s*,\s*"GET"\s*\]/.test(s3Tf) || /allowed_methods\s*=\s*\[\s*"GET"\s*,\s*"PUT"\s*\]/.test(s3Tf), "Vault CORS methods must be PUT and GET only");
});

check("B4", "DynamoDB PAY_PER_REQUEST, PK/SK, GSI1 (GSI1PK/GSI1SK), TTL expiresAt enabled", () => {
  const ddbTf = stripHclComments(readText("infra/dynamodb.tf"));
  assert(/billing_mode\s*=\s*"PAY_PER_REQUEST"/.test(ddbTf), "DynamoDB must use PAY_PER_REQUEST");
  assert(/hash_key\s*=\s*"PK"/.test(ddbTf) && /range_key\s*=\s*"SK"/.test(ddbTf), "DynamoDB must use PK/SK");
  assert(/name\s*=\s*"GSI1"/.test(ddbTf) && /hash_key\s*=\s*"GSI1PK"/.test(ddbTf) && /range_key\s*=\s*"GSI1SK"/.test(ddbTf), "DynamoDB must define GSI1 on GSI1PK/GSI1SK");
  assert(/attribute_name\s*=\s*"expiresAt"/.test(ddbTf) && /enabled\s*=\s*true/.test(ddbTf), "DynamoDB TTL on expiresAt must be enabled");
});

check("B5", ">= 6 CloudWatch alarms targeting SNS topic without alias/aws/sns", () => {
  const monTf = stripHclComments(readText("infra/monitoring.tf"));
  const alarms = monTf.match(/resource\s+"aws_cloudwatch_metric_alarm"\s+"[^"]+"/g) ?? [];
  assert(alarms.length >= 6, `Expected >= 6 CloudWatch alarms, found ${alarms.length}`);
  assert(!monTf.includes("alias/aws/sns"), "SNS topic must not use alias/aws/sns");
  assert(/alarm_actions\s*=\s*\[[^\]]*aws_sns_topic/.test(monTf), "Alarms must publish to SNS topic");
});

check("B6", "Cycle-free design: no cors_configuration on API GW, no API origin in CloudFront", () => {
  const apiTf = stripHclComments(readText("infra/apigateway.tf"));
  const cfTf = stripHclComments(readText("infra/cloudfront.tf"));
  assert(!/cors_configuration\s*\{/.test(apiTf), "API Gateway must NOT have cors_configuration");
  const origins = cfTf.match(/\borigin\s*\{/g) ?? [];
  assert(origins.length === 1, `CloudFront must have exactly 1 origin (S3 frontend), found ${origins.length}`);
  assert(!/domain_name\s*=\s*.*apigateway/i.test(cfTf), "CloudFront must not have an API Gateway origin");
});

check("B7", "Cost & AGENTS.md Region guard: zero hourly-cost resources, ap-south-1 only, no us-east-1 alias", () => {
  const forbiddenPatterns = [
    /\baws_instance\b/,
    /\baws_db_instance\b/,
    /\baws_rds_/,
    /\baws_nat_gateway\b/,
    /\baws_lb\b/,
    /\baws_alb\b/,
    /\baws_vpc\b/,
    /\baws_vpc_endpoint\b/,
    /\blambda_function_association\b/,
    /\baws_cloudfront_function\b/,
    /\baws_cloudformation_stack_set\b/,
    /\baws_wafv2\b/,
    /\breserved_concurrent_executions\b/,
  ];
  const otherRegionRe = /\b(?:us|eu|ap|ca|sa|me|af|il)-(?:east|west|north|south|central|northeast|southeast|northwest|southwest)-[1-4]\b/g;

  for (const { file, clean } of allTfRaw) {
    for (const pat of forbiddenPatterns) {
      assert(!pat.test(clean), `Forbidden resource/setting ${pat} found in ${file}`);
    }
    if (/provider\s+"aws"\s*\{[^}]*\balias\s*=/s.test(clean)) {
      throw new Error(`Provider alias found in ${file}`);
    }
    const regions = clean.match(otherRegionRe) ?? [];
    for (const r of regions) {
      assert(r === "ap-south-1", `Non-ap-south-1 region "${r}" found in ${file}`);
    }
  }
});

check("B8", "Lambdas use nodejs24.x, arm64, exact §2.4 env vars, no AWS_REGION", () => {
  const lambdaTf = stripHclComments(readText("infra/lambda.tf"));
  assert(/runtime\s*=\s*"nodejs24\.x"/.test(lambdaTf), "Lambda runtime must be nodejs24.x");
  assert(/architectures\s*=\s*\[\s*"arm64"\s*\]/.test(lambdaTf), "Lambda architecture must be arm64");
  assert(!/\bAWS_REGION\s*=/.test(lambdaTf), "Lambda env must not set reserved AWS_REGION");
  for (const envKey of [
    "TABLE_NAME",
    "VAULT_BUCKET",
    "FRONTEND_URL",
    "PRESIGN_TTL_SECONDS",
    "MAX_UPLOAD_BYTES",
    "FILE_TTL_DAYS",
    "API_BASE_URL",
    "USER_POOL_ID",
    "GITHUB_BROKER_CLIENT_ID",
    "GITHUB_CLIENT_ID_PARAM",
    "GITHUB_CLIENT_SECRET_PARAM",
    "LOG_LEVEL",
  ]) {
    assert(new RegExp(`\\b${envKey}\\s*=`).test(lambdaTf), `Missing Lambda env var ${envKey} in infra/lambda.tf`);
  }
});

// ============================================================================
// SECTION D: User-side / Frontend
// ============================================================================

check("D1", "CloudFront & frontend-serve Lambda both enforce all 7 security headers & exact CSP", () => {
  const cfTf = stripHclComments(readText("infra/cloudfront.tf"));
  assert(/viewer_protocol_policy\s*=\s*"redirect-to-https"/.test(cfTf), "CloudFront must redirect-to-https");
  assert(/minimum_protocol_version\s*=.*"TLSv1\.2_2021"/.test(cfTf), "Custom cert branch must enforce TLSv1.2_2021");
  assert(/access_control_max_age_sec\s*=\s*63072000/.test(cfTf), "HSTS max-age must be 63072000");
  assert(/include_subdomains\s*=\s*true/.test(cfTf), "HSTS must include subdomains");
  assert(/frame_option\s*=\s*"DENY"/.test(cfTf), "X-Frame-Options must be DENY");
  assert(/referrer_policy\s*=\s*"no-referrer"/.test(cfTf), "Referrer-Policy must be no-referrer");
  assert(/content_type_options\s*\{[^}]*override\s*=\s*true/s.test(cfTf), "X-Content-Type-Options nosniff must be enabled");
  assert(/Permissions-Policy/.test(cfTf), "Permissions-Policy custom header missing in cloudfront.tf");
  assert(/Cross-Origin-Opener-Policy/.test(cfTf), "Cross-Origin-Opener-Policy custom header missing in cloudfront.tf");

  const expectedCsp =
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' ${aws_apigatewayv2_api.this.api_endpoint} ${local.cognito_domain_url} ${local.vault_bucket_host}; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; upgrade-insecure-requests";
  assert(cfTf.includes(expectedCsp), "CloudFront CSP does not exactly match SPEC §4.1");

  // Also verify all 7 security headers + exact CSP in backend/src/frontend-serve.mjs
  const fsMjs = readText("backend/src/frontend-serve.mjs");
  for (const headerName of [
    "Strict-Transport-Security",
    "Content-Security-Policy",
    "X-Content-Type-Options",
    "X-Frame-Options",
    "Referrer-Policy",
    "Permissions-Policy",
    "Cross-Origin-Opener-Policy",
  ]) {
    assert(fsMjs.includes(`"${headerName}"`), `Missing security header ${headerName} in backend/src/frontend-serve.mjs`);
  }
  const expectedLambdaCsp =
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' ${config.apiBaseUrl} ${config.cognitoDomainUrl} ${config.vaultBucketHost}; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; upgrade-insecure-requests";
  assert(fsMjs.includes(expectedLambdaCsp), "frontend-serve.mjs CSP does not match CloudFront CSP");
});

check("D2", "Static scan of frontend/**/*.html: zero inline scripts/styles/handlers/external URLs", () => {
  const htmlFiles = walkFiles("frontend", (f) => f.endsWith(".html"));
  assert(htmlFiles.length >= 3, `Expected >= 3 HTML files, found ${htmlFiles.length}`);
  for (const rel of htmlFiles) {
    const html = readText(rel);
    // Any <script ...> with non-whitespace body
    const scriptMatches = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    for (const m of scriptMatches) {
      assert(m[1].trim() === "", `Inline <script> body found in ${rel}`);
    }
    assert(!/<style\b/i.test(html), `<style> tag found in ${rel}`);
    assert(!/\bstyle\s*=/i.test(html), `Inline style= attribute found in ${rel}`);
    assert(!/\son[a-z]+\s*=/i.test(html), `Inline event handler (on*=) found in ${rel}`);
    assert(!/javascript:/i.test(html), `javascript: URL found in ${rel}`);
    assert(!/http:\/\//i.test(html), `http:// URL found in ${rel}`);
    assert(!/https:\/\//i.test(html), `External https:// URL found in ${rel}`);
  }
});

check("D3", "Static scan of frontend/**/*.js: zero XSS sinks, zero localStorage, sessionStorage keys restricted", () => {
  const jsFiles = walkFiles("frontend/js", (f) => f.endsWith(".js"));
  assert(jsFiles.length >= 5, `Expected >= 5 JS files in frontend/js, found ${jsFiles.length}`);
  const forbidden = [
    /\binnerHTML\b/,
    /\bouterHTML\b/,
    /\binsertAdjacentHTML\b/,
    /\bdocument\.write\b/,
    /\beval\s*\(/,
    /\bnew\s+Function\b/,
    /\blocalStorage\b/,
  ];
  for (const rel of jsFiles) {
    const src = readText(rel);
    for (const pat of forbidden) {
      assert(!pat.test(src), `Forbidden pattern ${pat} found in ${rel}`);
    }
    if (src.includes("sessionStorage")) {
      // Verify only vault.pkce and vault.session keys are used
      const directKeyCalls = [...src.matchAll(/sessionStorage\.(?:getItem|setItem|removeItem)\s*\(\s*["'`]([^"'`]+)["'`]/g)];
      for (const m of directKeyCalls) {
        assert(
          m[1] === "vault.pkce" || m[1] === "vault.session",
          `Unexpected sessionStorage key "${m[1]}" in ${rel}`
        );
      }
    }
  }
});

check("D4", "PKCE uses S256, crypto.getRandomValues, crypto.subtle.digest('SHA-256'), state check & history.replaceState", () => {
  const authJs = readText("frontend/js/auth.js");
  const cbJs = readText("frontend/js/callback.js");
  assert(authJs.includes("S256"), "PKCE must use S256");
  assert(authJs.includes("crypto.getRandomValues"), "PKCE must use crypto.getRandomValues");
  assert(/crypto\.subtle\.digest\(\s*["']SHA-256["']/.test(authJs), "PKCE must use crypto.subtle.digest('SHA-256', ...)");
  assert(cbJs.includes("history.replaceState"), "callback.js must clear URL params/fragment via history.replaceState");
  // Ensure history.replaceState appears inside handleCallback before token exchange calls
  const fnIdx = cbJs.indexOf("async function handleCallback");
  const fnBody = fnIdx !== -1 ? cbJs.slice(fnIdx) : cbJs;
  const replaceIdx = fnBody.indexOf("history.replaceState");
  const exchangeIdx = fnBody.indexOf("exchangeCognitoCode");
  const ghExchangeIdx = fnBody.indexOf("exchangeGithubCode");
  assert(replaceIdx !== -1, "history.replaceState must be called inside handleCallback");
  assert(exchangeIdx === -1 || replaceIdx < exchangeIdx, "history.replaceState must run before exchangeCognitoCode");
  assert(ghExchangeIdx === -1 || replaceIdx < ghExchangeIdx, "history.replaceState must run before exchangeGithubCode");
});

check("D5", "frontend/config.js keys === local.frontend_config keys === SPEC §2.5 (10 keys)", () => {
  const expectedKeys = [
    "apiBaseUrl",
    "cognitoDomain",
    "githubEnabled",
    "googleEnabled",
    "logoutUri",
    "maxUploadBytes",
    "redirectUri",
    "region",
    "userPoolClientId",
    "userPoolId",
  ];

  // Evaluate frontend/config.js in a sandboxed VM
  const sandbox = { window: {} };
  vm.runInNewContext(readText("frontend/config.js"), sandbox);
  const cfg = sandbox.window.VAULT_CONFIG;
  assert(cfg && Object.isFrozen(cfg), "window.VAULT_CONFIG must exist and be Object.freeze()'d");
  const actualFrontendKeys = Object.keys(cfg).sort();
  assert(
    JSON.stringify(actualFrontendKeys) === JSON.stringify(expectedKeys),
    `frontend/config.js keys mismatch. Got: ${actualFrontendKeys.join(", ")}`
  );

  // Extract keys from infra/locals.tf frontend_config block
  const localsTf = stripHclComments(readText("infra/locals.tf"));
  const blockMatch = localsTf.match(/frontend_config\s*=\s*\{([\s\S]*?)\n\s*\}/);
  assert(blockMatch, "Could not find frontend_config block in infra/locals.tf");
  const tfKeys = [...blockMatch[1].matchAll(/^\s*([A-Za-z0-9_]+)\s*=/gm)].map((m) => m[1]).sort();
  assert(
    JSON.stringify(tfKeys) === JSON.stringify(expectedKeys),
    `infra/locals.tf frontend_config keys mismatch. Got: ${tfKeys.join(", ")}`
  );
});

check("D6", "Presigned PUT sends no Authorization header and upload flow calls /complete afterwards", () => {
  const apiJs = readText("frontend/js/api.js");
  const appJs = readText("frontend/js/app.js");
  const uploadFnMatch = apiJs.match(/export\s+async\s+function\s+uploadToPresignedUrl[\s\S]*?\n\}/);
  assert(uploadFnMatch, "uploadToPresignedUrl not found in frontend/js/api.js");
  const uploadBodyNoComments = uploadFnMatch[0].replace(/\/\/.*$/gm, "");
  assert(!/headers\s*\[\s*["']Authorization["']\s*\]/i.test(uploadBodyNoComments) && !/Authorization\s*:/i.test(uploadBodyNoComments), "uploadToPresignedUrl must NOT set Authorization header");
  assert(!/Bearer\s/i.test(uploadBodyNoComments), "uploadToPresignedUrl must NOT send Bearer token");
  assert(appJs.includes("/files/upload-url"), "app.js must call /files/upload-url");
  assert(appJs.includes("uploadToPresignedUrl"), "app.js must call uploadToPresignedUrl");
  assert(/\/complete/.test(appJs), "app.js must call /files/{fileId}/complete after PUT");
});

// ============================================================================
// Summary
// ============================================================================

const passed = results.filter((r) => r.pass).length;
const failed = results.filter((r) => !r.pass).length;
console.log(`\nSummary: ${passed} passed, ${failed} failed (total ${results.length})`);
process.exit(failed > 0 ? 1 : 0);
