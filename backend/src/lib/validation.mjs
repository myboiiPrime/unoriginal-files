import { HttpError } from "./errors.mjs";

const FILE_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const SHARE_TOKEN_RE = /^(?:[A-Za-z0-9_-]{16}|[A-Za-z0-9_-]{43})$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const CONTENT_TYPE_RE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i;

const DANGEROUS_CONTENT_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/javascript",
  "application/javascript",
  "application/x-msdownload",
  "text/xml",
  "application/xml",
]);

export function validateFileId(value) {
  if (typeof value !== "string" || !FILE_ID_RE.test(value)) {
    throw new HttpError(400, "bad_request", "Invalid fileId.");
  }
  return value;
}

export function validateToken(value, errorCode = "bad_request") {
  if (typeof value !== "string" || !TOKEN_RE.test(value)) {
    throw new HttpError(400, errorCode, "Invalid token.");
  }
  return value;
}

export function validateShareToken(value) {
  if (typeof value !== "string" || !SHARE_TOKEN_RE.test(value)) {
    throw new HttpError(400, "bad_request", "Invalid share token.");
  }
  return value;
}

export function sanitizeFileName(value) {
  if (typeof value !== "string") {
    throw new HttpError(400, "bad_request", "Invalid fileName.");
  }
  const trimmed = value.trim();
  if (
    trimmed.length < 1 ||
    trimmed.length > 180 ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    CONTROL_CHAR_RE.test(trimmed)
  ) {
    throw new HttpError(400, "bad_request", "Invalid fileName.");
  }
  return trimmed;
}

export function normalizeContentType(value) {
  if (typeof value !== "string") {
    throw new HttpError(400, "bad_request", "Invalid contentType.");
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 100 || !CONTENT_TYPE_RE.test(trimmed)) {
    throw new HttpError(400, "bad_request", "Invalid contentType.");
  }
  const lowered = trimmed.toLowerCase();
  if (DANGEROUS_CONTENT_TYPES.has(lowered)) {
    return "application/octet-stream";
  }
  return lowered;
}

export function validateSize(value, maxUploadBytes) {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > maxUploadBytes
  ) {
    throw new HttpError(400, "bad_request", "Invalid file size.");
  }
  return value;
}

export function resolvePresignTtl(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    return 60;
  }
  return Math.min(60, Math.floor(num));
}

export function contentDisposition(fileName) {
  const asciiFallback = fileName.replace(/[^A-Za-z0-9._ -]/g, "_");
  const encoded = encodeURIComponent(fileName);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

export function parseShareOptions(body) {
  if (body === null || body === undefined) {
    return { expiresInHours: 24, maxDownloads: 5 };
  }
  if (typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "bad_request", "Invalid request body.");
  }
  const expiresInHours =
    body.expiresInHours === undefined ? 24 : body.expiresInHours;
  const maxDownloads =
    body.maxDownloads === undefined ? 5 : body.maxDownloads;

  if (
    typeof expiresInHours !== "number" ||
    !Number.isInteger(expiresInHours) ||
    expiresInHours < 1 ||
    expiresInHours > 168
  ) {
    throw new HttpError(400, "bad_request", "expiresInHours must be an integer between 1 and 168.");
  }
  if (
    typeof maxDownloads !== "number" ||
    !Number.isInteger(maxDownloads) ||
    maxDownloads < 1 ||
    maxDownloads > 100
  ) {
    throw new HttpError(400, "bad_request", "maxDownloads must be an integer between 1 and 100.");
  }
  return { expiresInHours, maxDownloads };
}
