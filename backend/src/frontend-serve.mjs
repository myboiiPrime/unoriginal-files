import { GetObjectCommand } from "@aws-sdk/client-s3";
import { loadFrontendServeConfig } from "./lib/config.mjs";
import { getS3 } from "./lib/clients.mjs";
import { log } from "./lib/log.mjs";

const ALLOWED_ASSETS = Object.freeze(
  new Map([
    ["/", { key: "index.html", contentType: "text/html; charset=utf-8", cacheControl: "no-cache" }],
    ["/index.html", { key: "index.html", contentType: "text/html; charset=utf-8", cacheControl: "no-cache" }],
    ["/callback.html", { key: "callback.html", contentType: "text/html; charset=utf-8", cacheControl: "no-cache" }],
    ["/share.html", { key: "share.html", contentType: "text/html; charset=utf-8", cacheControl: "no-cache" }],
    ["/s", { key: "share.html", contentType: "text/html; charset=utf-8", cacheControl: "no-cache" }],
    ["/config.js", { key: "config.js", contentType: "text/javascript; charset=utf-8", cacheControl: "no-cache" }],
    ["/favicon.svg", { key: "favicon.svg", contentType: "image/svg+xml", cacheControl: "public, max-age=300" }],
    ["/css/app.css", { key: "css/app.css", contentType: "text/css; charset=utf-8", cacheControl: "public, max-age=300" }],
    ["/js/api.js", { key: "js/api.js", contentType: "text/javascript; charset=utf-8", cacheControl: "public, max-age=300" }],
    ["/js/app.js", { key: "js/app.js", contentType: "text/javascript; charset=utf-8", cacheControl: "public, max-age=300" }],
    ["/js/auth.js", { key: "js/auth.js", contentType: "text/javascript; charset=utf-8", cacheControl: "public, max-age=300" }],
    ["/js/callback.js", { key: "js/callback.js", contentType: "text/javascript; charset=utf-8", cacheControl: "public, max-age=300" }],
    ["/js/dom.js", { key: "js/dom.js", contentType: "text/javascript; charset=utf-8", cacheControl: "public, max-age=300" }],
    ["/js/share.js", { key: "js/share.js", contentType: "text/javascript; charset=utf-8", cacheControl: "public, max-age=300" }],
  ])
);

function isNotFoundError(err) {
  return (
    err?.name === "NoSuchKey" ||
    err?.name === "NotFound" ||
    err?.$metadata?.httpStatusCode === 404
  );
}

function defaultFrontendServeDeps() {
  return {
    config: loadFrontendServeConfig(process.env),
    s3: getS3(),
  };
}

export function createFrontendServeHandler(deps) {
  const { config, s3 } = deps;

  const csp = `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' ${config.apiBaseUrl} ${config.cognitoDomainUrl} ${config.vaultBucketHost}; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; upgrade-insecure-requests`;
  const securityHeaders = Object.freeze({
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
    "Content-Security-Policy": csp,
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
    "Cross-Origin-Opener-Policy": "same-origin",
  });

  function notFoundResponse() {
    return {
      statusCode: 404,
      headers: {
        ...securityHeaders,
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      },
      body: "Not Found",
    };
  }

  return async function handler(event) {
    const rawPath = event?.rawPath || "/";
    const asset = ALLOWED_ASSETS.get(rawPath);
    if (!asset) {
      return notFoundResponse();
    }

    try {
      const res = await s3.send(
        new GetObjectCommand({
          Bucket: config.frontendBucket,
          Key: asset.key,
        })
      );
      const body = await res.Body.transformToString("utf-8");
      return {
        statusCode: 200,
        headers: {
          ...securityHeaders,
          "Content-Type": asset.contentType,
          "Cache-Control": asset.cacheControl,
        },
        body,
      };
    } catch (err) {
      if (isNotFoundError(err)) {
        return notFoundResponse();
      }
      log("error", "frontend_serve_error", { errorName: err?.name ?? "Error" });
      return {
        statusCode: 500,
        headers: {
          ...securityHeaders,
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        },
        body: "Internal Server Error",
      };
    }
  };
}

let _default;

export const handler = async (event, context) => {
  _default ??= createFrontendServeHandler(defaultFrontendServeDeps());
  return _default(event, context);
};
