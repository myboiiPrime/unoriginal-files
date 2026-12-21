import { HttpError } from "./errors.mjs";

export function corsHeaders(frontendUrl) {
  return {
    "Access-Control-Allow-Origin": frontendUrl,
    Vary: "Origin",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
}

export function json(statusCode, body, frontendUrl) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(frontendUrl),
    },
    body: JSON.stringify(body),
  };
}

export function noContent(frontendUrl) {
  return {
    statusCode: 204,
    headers: {
      ...corsHeaders(frontendUrl),
    },
    body: "",
  };
}

export function preflight(frontendUrl) {
  return {
    statusCode: 204,
    headers: {
      ...corsHeaders(frontendUrl),
      "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "authorization,content-type",
      "Access-Control-Max-Age": "600",
    },
    body: "",
  };
}

export function redirect(location, cookies = []) {
  const response = {
    statusCode: 302,
    headers: {
      Location: location,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
    body: "",
  };
  if (Array.isArray(cookies) && cookies.length > 0) {
    response.cookies = cookies;
  }
  return response;
}

export function parseJsonBody(event, maxBytes = 8192) {
  const rawBody = event?.body;
  if (rawBody === undefined || rawBody === null || rawBody === "") {
    return {};
  }
  if (typeof rawBody !== "string") {
    throw new HttpError(400, "bad_request", "Invalid request body.");
  }

  const buf = event.isBase64Encoded
    ? Buffer.from(rawBody, "base64")
    : Buffer.from(rawBody, "utf8");

  if (buf.byteLength > maxBytes) {
    throw new HttpError(413, "payload_too_large", "Request body exceeds maximum allowed size.");
  }

  let parsed;
  try {
    parsed = JSON.parse(buf.toString("utf8"));
  } catch {
    throw new HttpError(400, "bad_request", "Invalid JSON body.");
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "bad_request", "Request body must be a JSON object.");
  }
  return parsed;
}

export function getClaims(event) {
  return event?.requestContext?.authorizer?.jwt?.claims ?? {};
}

export function requireSub(event) {
  const claims = getClaims(event);
  const sub = typeof claims.sub === "string" && claims.sub.trim() !== "" ? claims.sub : null;
  if (!sub) {
    throw new HttpError(401, "unauthorized", "Authentication required.");
  }
  return {
    sub,
    email: typeof claims.email === "string" ? claims.email : undefined,
  };
}

export function readCookie(event, name) {
  const cookies = event?.cookies;
  if (!Array.isArray(cookies)) return null;
  const prefix = `${name}=`;
  for (const entry of cookies) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed.startsWith(prefix)) {
      return trimmed.slice(prefix.length);
    }
  }
  return null;
}
