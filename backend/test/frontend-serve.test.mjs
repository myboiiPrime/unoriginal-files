import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createFrontendServeHandler } from "../src/frontend-serve.mjs";
import { loadFrontendServeConfig } from "../src/lib/config.mjs";

const FRONTEND_BUCKET = "unoriginal-files-frontend-123456789012";
const API_BASE_URL = "https://abc1234567.execute-api.ap-south-1.amazonaws.com";
const COGNITO_DOMAIN_URL = "https://unoriginal-files-123456789012.auth.ap-south-1.amazoncognito.com";
const VAULT_BUCKET_HOST = "https://unoriginal-files-vault-123456789012.s3.ap-south-1.amazonaws.com";

const EXPECTED_CSP = `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' ${API_BASE_URL} ${COGNITO_DOMAIN_URL} ${VAULT_BUCKET_HOST}; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; upgrade-insecure-requests`;

function assertAllSevenSecurityHeaders(res) {
  assert.equal(
    res.headers["Strict-Transport-Security"],
    "max-age=63072000; includeSubDomains; preload"
  );
  assert.equal(res.headers["Content-Security-Policy"], EXPECTED_CSP);
  assert.equal(res.headers["X-Content-Type-Options"], "nosniff");
  assert.equal(res.headers["X-Frame-Options"], "DENY");
  assert.equal(res.headers["Referrer-Policy"], "no-referrer");
  assert.equal(
    res.headers["Permissions-Policy"],
    "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()"
  );
  assert.equal(res.headers["Cross-Origin-Opener-Policy"], "same-origin");
}

function createFakeS3(objects = new Map(), errorForKey = new Map()) {
  const calls = [];
  return {
    calls,
    async send(cmd) {
      calls.push({ name: cmd.constructor.name, input: structuredClone(cmd.input) });
      const err = errorForKey.get(cmd.input.Key);
      if (err) throw err;
      if (!objects.has(cmd.input.Key)) {
        const notFound = new Error("The specified key does not exist.");
        notFound.name = "NoSuchKey";
        notFound.$metadata = { httpStatusCode: 404 };
        throw notFound;
      }
      const text = objects.get(cmd.input.Key);
      return {
        Body: {
          async transformToString(encoding) {
            assert.equal(encoding, "utf-8");
            return text;
          },
        },
      };
    },
  };
}

function createTestHandler({ objects, errorForKey } = {}) {
  const s3 = createFakeS3(objects, errorForKey);
  const handler = createFrontendServeHandler({
    config: {
      frontendBucket: FRONTEND_BUCKET,
      apiBaseUrl: API_BASE_URL,
      cognitoDomainUrl: COGNITO_DOMAIN_URL,
      vaultBucketHost: VAULT_BUCKET_HOST,
      logLevel: "info",
    },
    s3,
  });
  return { handler, s3 };
}

describe("frontend-serve (CloudFront-free HTTPS fallback)", () => {
  it("lazy import with empty env does not throw; loadFrontendServeConfig validates required vars", async () => {
    const mod = await import("../src/frontend-serve.mjs");
    assert.equal(typeof mod.handler, "function");
    assert.equal(typeof mod.createFrontendServeHandler, "function");
    assert.throws(() => loadFrontendServeConfig({}), /Missing required environment variable/);

    const cfg = loadFrontendServeConfig({
      FRONTEND_BUCKET,
      API_BASE_URL: `${API_BASE_URL}/`,
      COGNITO_DOMAIN_URL: `${COGNITO_DOMAIN_URL}///`,
      VAULT_BUCKET_HOST: `${VAULT_BUCKET_HOST}/`,
    });
    assert.ok(Object.isFrozen(cfg));
    assert.equal(cfg.apiBaseUrl, API_BASE_URL);
    assert.equal(cfg.cognitoDomainUrl, COGNITO_DOMAIN_URL);
    assert.equal(cfg.vaultBucketHost, VAULT_BUCKET_HOST);
  });

  it("GET / serves index.html with no-cache, text/html, and all 7 security headers + exact CSP", async () => {
    const objects = new Map([["index.html", "<!doctype html><title>Vault</title>"]]);
    const { handler, s3 } = createTestHandler({ objects });

    const res = await handler({ rawPath: "/" });
    assert.equal(res.statusCode, 200);
    assertAllSevenSecurityHeaders(res);
    assert.equal(res.headers["Content-Type"], "text/html; charset=utf-8");
    assert.equal(res.headers["Cache-Control"], "no-cache");
    assert.equal(res.body, "<!doctype html><title>Vault</title>");
    assert.equal(s3.calls.length, 1);
    assert.equal(s3.calls[0].name, "GetObjectCommand");
    assert.deepEqual(s3.calls[0].input, { Bucket: FRONTEND_BUCKET, Key: "index.html" });
  });

  it("GET /s serves share.html with no-cache, text/html, and all 7 security headers", async () => {
    const objects = new Map([["share.html", "<!doctype html><title>Share</title>"]]);
    const { handler, s3 } = createTestHandler({ objects });

    const res = await handler({ rawPath: "/s" });
    assert.equal(res.statusCode, 200);
    assertAllSevenSecurityHeaders(res);
    assert.equal(res.headers["Content-Type"], "text/html; charset=utf-8");
    assert.equal(res.headers["Cache-Control"], "no-cache");
    assert.equal(res.body, "<!doctype html><title>Share</title>");
    assert.equal(s3.calls.length, 1);
    assert.equal(s3.calls[0].name, "GetObjectCommand");
    assert.deepEqual(s3.calls[0].input, { Bucket: FRONTEND_BUCKET, Key: "share.html" });
  });

  it("GET /config.js uses no-cache and GET /js/app.js uses public, max-age=300", async () => {
    const objects = new Map([
      ["config.js", "window.VAULT_CONFIG = Object.freeze({});"],
      ["js/app.js", "export const ok = true;"],
    ]);
    const { handler, s3 } = createTestHandler({ objects });

    const cfgRes = await handler({ rawPath: "/config.js" });
    assert.equal(cfgRes.statusCode, 200);
    assertAllSevenSecurityHeaders(cfgRes);
    assert.equal(cfgRes.headers["Content-Type"], "text/javascript; charset=utf-8");
    assert.equal(cfgRes.headers["Cache-Control"], "no-cache");
    assert.equal(cfgRes.body, "window.VAULT_CONFIG = Object.freeze({});");

    const appRes = await handler({ rawPath: "/js/app.js" });
    assert.equal(appRes.statusCode, 200);
    assertAllSevenSecurityHeaders(appRes);
    assert.equal(appRes.headers["Content-Type"], "text/javascript; charset=utf-8");
    assert.equal(appRes.headers["Cache-Control"], "public, max-age=300");
    assert.equal(appRes.body, "export const ok = true;");
    assert.equal(s3.calls.length, 2);
  });

  it("unknown and traversal paths return 404 with all 7 security headers, no-store, and zero S3 calls", async () => {
    const { handler, s3 } = createTestHandler();
    const disallowed = [
      "/../etc/passwd",
      "/config.example.js",
      "/unknown",
      "/uploads/secret",
      "/js/../config.js",
      "//index.html",
    ];

    for (const rawPath of disallowed) {
      const res = await handler({ rawPath });
      assert.equal(res.statusCode, 404, `Expected 404 for ${rawPath}`);
      assertAllSevenSecurityHeaders(res);
      assert.equal(res.headers["Content-Type"], "text/plain; charset=utf-8");
      assert.equal(res.headers["Cache-Control"], "no-store");
      assert.equal(res.body, "Not Found");
    }
    assert.equal(s3.calls.length, 0, "Expected zero S3 calls for disallowed paths");
  });

  it("S3 NoSuchKey returns 404; unexpected S3 error returns 500 without leaking AWS error details", async () => {
    const unexpectedErr = new Error("Internal AWS S3 secret diagnostic details");
    unexpectedErr.name = "InternalServiceError";

    const { handler } = createTestHandler({
      objects: new Map(),
      errorForKey: new Map([["js/app.js", unexpectedErr]]),
    });

    // Missing object in S3 -> 404
    const res404 = await handler({ rawPath: "/share.html" });
    assert.equal(res404.statusCode, 404);
    assertAllSevenSecurityHeaders(res404);
    assert.equal(res404.headers["Cache-Control"], "no-store");
    assert.equal(res404.body, "Not Found");

    // Unexpected S3 failure -> 500 without leaking message/stack
    const captured = [];
    const origLog = console.log;
    console.log = (...args) => captured.push(args.join(" "));
    let res500;
    try {
      res500 = await handler({ rawPath: "/js/app.js" });
    } finally {
      console.log = origLog;
    }

    assert.equal(res500.statusCode, 500);
    assertAllSevenSecurityHeaders(res500);
    assert.equal(res500.headers["Content-Type"], "text/plain; charset=utf-8");
    assert.equal(res500.headers["Cache-Control"], "no-store");
    assert.equal(res500.body, "Internal Server Error");
    assert.ok(!res500.body.includes("Internal AWS S3 secret diagnostic details"));
    assert.ok(!captured.join("\n").includes("Internal AWS S3 secret diagnostic details"));
  });
});
