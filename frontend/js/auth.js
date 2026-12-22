const PKCE_KEY = "vault.pkce";
const SESSION_KEY = "vault.session";
const EXPIRY_SKEW_MS = 30000;

export function getConfig() {
  const cfg = window.VAULT_CONFIG;
  if (!cfg || typeof cfg !== "object") {
    throw new Error("Application configuration is missing.");
  }
  return cfg;
}

function stripTrailingSlash(url) {
  return String(url || "").replace(/\/+$/, "");
}

function toBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomBase64Url(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

async function sha256Base64Url(input) {
  const encoded = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return toBase64Url(new Uint8Array(digest));
}

function decodeJwtEmailForDisplay(idToken) {
  // Decoded for display purposes only; never trusted for authorization.
  try {
    const parts = String(idToken || "").split(".");
    if (parts.length !== 3) {
      return "";
    }
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
    const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    return typeof payload.email === "string" ? payload.email : "";
  } catch {
    return "";
  }
}

export function savePkce(pkce) {
  sessionStorage.setItem(PKCE_KEY, JSON.stringify(pkce));
}

export function loadPkce() {
  const raw = sessionStorage.getItem(PKCE_KEY);
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function clearPkce() {
  sessionStorage.removeItem(PKCE_KEY);
}

export function saveTokens({ idToken, accessToken, expiresIn }) {
  const ttlSeconds = Number(expiresIn);
  const expiresAt = Date.now() + (Number.isFinite(ttlSeconds) && ttlSeconds > 0 ? ttlSeconds : 3600) * 1000;
  const session = {
    idToken: String(idToken),
    accessToken: String(accessToken || ""),
    expiresAt,
    email: decodeJwtEmailForDisplay(idToken)
  };
  // Never store refresh tokens.
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
  return session;
}

export function getSession() {
  const raw = sessionStorage.getItem(SESSION_KEY);
  if (!raw) {
    return null;
  }
  try {
    const session = JSON.parse(raw);
    if (!session || typeof session.idToken !== "string" || typeof session.expiresAt !== "number") {
      return null;
    }
    return session;
  } catch {
    return null;
  }
}

export function clearSession() {
  sessionStorage.removeItem(SESSION_KEY);
}

export function isSessionValid(session = getSession()) {
  if (!session || !session.idToken) {
    return false;
  }
  return session.expiresAt - EXPIRY_SKEW_MS > Date.now();
}

export async function startPkceLogin(identityProvider = "COGNITO") {
  const cfg = getConfig();
  const verifier = randomBase64Url(48);
  const challenge = await sha256Base64Url(verifier);
  const state = randomBase64Url(32);

  savePkce({
    verifier,
    state,
    createdAt: Date.now()
  });

  const cognitoDomain = stripTrailingSlash(cfg.cognitoDomain);
  const params = new URLSearchParams({
    response_type: "code",
    client_id: cfg.userPoolClientId,
    redirect_uri: cfg.redirectUri,
    scope: "openid email profile",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    identity_provider: identityProvider
  });

  window.location.assign(`${cognitoDomain}/oauth2/authorize?${params.toString()}`);
}

export function startGithubLogin() {
  const cfg = getConfig();
  const apiBaseUrl = stripTrailingSlash(cfg.apiBaseUrl);
  window.location.assign(`${apiBaseUrl}/auth/github/start`);
}

export function logout() {
  const cfg = getConfig();
  clearPkce();
  clearSession();
  const cognitoDomain = stripTrailingSlash(cfg.cognitoDomain);
  const params = new URLSearchParams({
    client_id: cfg.userPoolClientId,
    logout_uri: cfg.logoutUri
  });
  window.location.assign(`${cognitoDomain}/logout?${params.toString()}`);
}

export async function exchangeCognitoCode(code, verifier) {
  const cfg = getConfig();
  const cognitoDomain = stripTrailingSlash(cfg.cognitoDomain);
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: cfg.userPoolClientId,
    code,
    redirect_uri: cfg.redirectUri,
    code_verifier: verifier
  });

  const response = await fetch(`${cognitoDomain}/oauth2/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: body.toString()
  });

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok || !data || !data.id_token) {
    throw new Error("Could not exchange authorization code for tokens.");
  }

  return saveTokens({
    idToken: data.id_token,
    accessToken: data.access_token || "",
    expiresIn: data.expires_in
  });
}

export async function exchangeGithubCode(code) {
  const cfg = getConfig();
  const apiBaseUrl = stripTrailingSlash(cfg.apiBaseUrl);
  const response = await fetch(`${apiBaseUrl}/auth/github/exchange`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ code })
  });

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok || !data || !data.idToken) {
    const message = data && typeof data.message === "string"
      ? data.message
      : "GitHub sign-in code is invalid or expired.";
    throw new Error(message);
  }

  return saveTokens({
    idToken: data.idToken,
    accessToken: data.accessToken || "",
    expiresIn: data.expiresIn
  });
}
