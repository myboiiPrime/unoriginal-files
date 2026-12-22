import { resolvePresignTtl } from "./validation.mjs";

function requireEnv(env, name) {
  const value = env[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value.trim();
}

function stripTrailingSlash(url) {
  return url.replace(/\/+$/, "");
}

function parsePositiveInt(raw, fallback, name) {
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid positive integer for environment variable: ${name}`);
  }
  return value;
}

export function loadVaultConfig(env = process.env) {
  return Object.freeze({
    tableName: requireEnv(env, "TABLE_NAME"),
    vaultBucket: requireEnv(env, "VAULT_BUCKET"),
    frontendUrl: stripTrailingSlash(requireEnv(env, "FRONTEND_URL")),
    presignTtlSeconds: resolvePresignTtl(env.PRESIGN_TTL_SECONDS),
    maxUploadBytes: parsePositiveInt(env.MAX_UPLOAD_BYTES, 104857600, "MAX_UPLOAD_BYTES"),
    fileTtlDays: parsePositiveInt(env.FILE_TTL_DAYS, 7, "FILE_TTL_DAYS"),
    logLevel: env.LOG_LEVEL ?? "info",
  });
}

export function loadGithubConfig(env = process.env) {
  return Object.freeze({
    tableName: requireEnv(env, "TABLE_NAME"),
    frontendUrl: stripTrailingSlash(requireEnv(env, "FRONTEND_URL")),
    apiBaseUrl: stripTrailingSlash(requireEnv(env, "API_BASE_URL")),
    userPoolId: requireEnv(env, "USER_POOL_ID"),
    githubBrokerClientId: requireEnv(env, "GITHUB_BROKER_CLIENT_ID"),
    githubClientIdParam: requireEnv(env, "GITHUB_CLIENT_ID_PARAM"),
    githubClientSecretParam: requireEnv(env, "GITHUB_CLIENT_SECRET_PARAM"),
    logLevel: env.LOG_LEVEL ?? "info",
  });
}

export function loadFrontendServeConfig(env = process.env) {
  return Object.freeze({
    frontendBucket: requireEnv(env, "FRONTEND_BUCKET"),
    apiBaseUrl: stripTrailingSlash(requireEnv(env, "API_BASE_URL")),
    cognitoDomainUrl: stripTrailingSlash(requireEnv(env, "COGNITO_DOMAIN_URL")),
    vaultBucketHost: stripTrailingSlash(requireEnv(env, "VAULT_BUCKET_HOST")),
    logLevel: env.LOG_LEVEL ?? "info",
  });
}
