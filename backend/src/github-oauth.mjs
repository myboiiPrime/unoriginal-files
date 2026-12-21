import {
  AdminGetUserCommand,
  AdminCreateUserCommand,
  AdminSetUserPasswordCommand,
  AdminInitiateAuthCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { GetParameterCommand } from "@aws-sdk/client-ssm";
import { loadGithubConfig } from "./lib/config.mjs";
import { getDdbDoc, getCognito, getSsm } from "./lib/clients.mjs";
import { HttpError } from "./lib/errors.mjs";
import { json, redirect, parseJsonBody, readCookie } from "./lib/http.mjs";
import { validateToken } from "./lib/validation.mjs";
import { randomToken as defaultRandomToken, sha256Hex, safeEqual } from "./lib/crypto.mjs";
import {
  putOAuthState,
  consumeOAuthState,
  putOAuthCode,
  consumeOAuthCode,
} from "./lib/repo.mjs";
import { log } from "./lib/log.mjs";

const STATE_COOKIE_NAME = "__Host-gh_state";
const STATE_TTL_SECONDS = 600;
const CODE_TTL_SECONDS = 60;
const FETCH_TIMEOUT_MS = 5000;

const CLEAR_STATE_COOKIE = `${STATE_COOKIE_NAME}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;

function makeStateCookie(state) {
  return `${STATE_COOKIE_NAME}=${state}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${STATE_TTL_SECONDS}`;
}

function getAttr(attributes, name) {
  if (!Array.isArray(attributes)) return undefined;
  const found = attributes.find((attr) => attr?.Name === name);
  return found?.Value;
}

function defaultGithubDeps() {
  return {
    config: loadGithubConfig(process.env),
    ddb: getDdbDoc(),
    cognito: getCognito(),
    ssm: getSsm(),
    fetch: globalThis.fetch,
    now: () => Date.now(),
    randomToken: defaultRandomToken,
  };
}

export function createGithubOAuthHandler(deps) {
  const {
    config,
    ddb,
    cognito,
    ssm,
    fetch = globalThis.fetch,
    now = () => Date.now(),
    randomToken = defaultRandomToken,
  } = deps;

  const repoCtx = { ddb, tableName: config.tableName };
  const frontendUrl = config.frontendUrl;
  const redirectUri = `${config.apiBaseUrl}/auth/github/callback`;

  let credsPromise;
  function getGithubCredentials() {
    if (!credsPromise) {
      credsPromise = (async () => {
        const [idRes, secretRes] = await Promise.all([
          ssm.send(
            new GetParameterCommand({
              Name: config.githubClientIdParam,
              WithDecryption: true,
            })
          ),
          ssm.send(
            new GetParameterCommand({
              Name: config.githubClientSecretParam,
              WithDecryption: true,
            })
          ),
        ]);
        const clientId = idRes?.Parameter?.Value;
        const clientSecret = secretRes?.Parameter?.Value;
        if (!clientId || !clientSecret) {
          throw new Error("Missing GitHub OAuth credentials in SSM.");
        }
        return { clientId, clientSecret };
      })().catch((err) => {
        credsPromise = undefined;
        throw err;
      });
    }
    return credsPromise;
  }

  function errorRedirect(reason) {
    return redirect(
      `${frontendUrl}/callback.html#github_error=${reason}`,
      [CLEAR_STATE_COOKIE]
    );
  }

  async function handleStart() {
    const { clientId } = await getGithubCredentials();
    const state = randomToken(32);
    const stateHash = sha256Hex(state);
    const nowSec = Math.floor(now() / 1000);

    await putOAuthState(repoCtx, stateHash, nowSec + STATE_TTL_SECONDS);

    const authorizeUrl = new URL("https://github.com/login/oauth/authorize");
    authorizeUrl.searchParams.set("client_id", clientId);
    authorizeUrl.searchParams.set("redirect_uri", redirectUri);
    authorizeUrl.searchParams.set("scope", "read:user user:email");
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("allow_signup", "true");

    return redirect(authorizeUrl.toString(), [makeStateCookie(state)]);
  }

  async function handleCallback(event) {
    const qs = event?.queryStringParameters ?? {};
    if (qs.error) {
      return errorRedirect("access_denied");
    }

    const state = qs.state;
    const ghCode = qs.code;
    const cookieState = readCookie(event, STATE_COOKIE_NAME);

    if (
      typeof state !== "string" ||
      state.length === 0 ||
      typeof cookieState !== "string" ||
      cookieState.length === 0 ||
      !safeEqual(cookieState, state)
    ) {
      return errorRedirect("invalid_state");
    }

    if (typeof ghCode !== "string" || ghCode.trim() === "") {
      return errorRedirect("github_login_failed");
    }

    const nowSec = Math.floor(now() / 1000);
    let stateRecord;
    try {
      stateRecord = await consumeOAuthState(repoCtx, sha256Hex(state));
    } catch (err) {
      if (err?.name === "ConditionalCheckFailedException") {
        return errorRedirect("invalid_state");
      }
      throw err;
    }

    if (!stateRecord || stateRecord.expiresAt <= nowSec) {
      return errorRedirect("invalid_state");
    }

    const { clientId, clientSecret } = await getGithubCredentials();

    const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": "unoriginal-files",
      },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code: ghCode,
        redirect_uri: redirectUri,
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!tokenRes.ok) {
      return errorRedirect("github_login_failed");
    }
    const tokenData = await tokenRes.json();
    const ghAccessToken = tokenData?.access_token;
    if (typeof ghAccessToken !== "string" || ghAccessToken === "") {
      return errorRedirect("github_login_failed");
    }

    const ghHeaders = {
      Authorization: `Bearer ${ghAccessToken}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "unoriginal-files",
    };

    const [userRes, emailsRes] = await Promise.all([
      fetch("https://api.github.com/user", {
        headers: ghHeaders,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      }),
      fetch("https://api.github.com/user/emails", {
        headers: ghHeaders,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      }),
    ]);

    if (!userRes.ok || !emailsRes.ok) {
      return errorRedirect("github_login_failed");
    }

    const ghUser = await userRes.json();
    const ghEmails = await emailsRes.json();
    const githubId = ghUser?.id !== undefined && ghUser?.id !== null ? String(ghUser.id) : null;
    if (!githubId || !Array.isArray(ghEmails)) {
      return errorRedirect("github_login_failed");
    }

    const primaryEmail = ghEmails.find((entry) => entry?.primary === true && entry?.verified === true);
    if (!primaryEmail?.email || typeof primaryEmail.email !== "string") {
      return errorRedirect("no_verified_email");
    }
    const email = primaryEmail.email.trim().toLowerCase();

    let existingUser = null;
    try {
      existingUser = await cognito.send(
        new AdminGetUserCommand({
          UserPoolId: config.userPoolId,
          Username: email,
        })
      );
    } catch (err) {
      if (err?.name !== "UserNotFoundException") {
        throw err;
      }
    }

    if (!existingUser) {
      await cognito.send(
        new AdminCreateUserCommand({
          UserPoolId: config.userPoolId,
          Username: email,
          MessageAction: "SUPPRESS",
          UserAttributes: [
            { Name: "email", Value: email },
            { Name: "email_verified", Value: "true" },
            { Name: "custom:github_id", Value: githubId },
          ],
        })
      );
    } else {
      const existingGithubId = getAttr(existingUser.UserAttributes, "custom:github_id");
      if (!existingGithubId || !safeEqual(existingGithubId, githubId)) {
        return errorRedirect("account_exists");
      }
    }

    const password = `${randomToken(32)}Aa1!`;
    await cognito.send(
      new AdminSetUserPasswordCommand({
        UserPoolId: config.userPoolId,
        Username: email,
        Password: password,
        Permanent: true,
      })
    );

    const authRes = await cognito.send(
      new AdminInitiateAuthCommand({
        UserPoolId: config.userPoolId,
        ClientId: config.githubBrokerClientId,
        AuthFlow: "ADMIN_USER_PASSWORD_AUTH",
        AuthParameters: {
          USERNAME: email,
          PASSWORD: password,
        },
      })
    );

    if (authRes?.ChallengeName) {
      return errorRedirect("github_login_failed");
    }

    const idToken = authRes?.AuthenticationResult?.IdToken;
    const accessToken = authRes?.AuthenticationResult?.AccessToken;
    const expiresIn = authRes?.AuthenticationResult?.ExpiresIn;

    if (!idToken || !accessToken || typeof expiresIn !== "number") {
      return errorRedirect("github_login_failed");
    }

    const exchangeCode = randomToken(32);
    await putOAuthCode(repoCtx, sha256Hex(exchangeCode), {
      idToken,
      accessToken,
      expiresIn,
      expiresAt: nowSec + CODE_TTL_SECONDS,
    });

    return redirect(
      `${frontendUrl}/callback.html#github_code=${exchangeCode}`,
      [CLEAR_STATE_COOKIE]
    );
  }

  async function handleExchange(event) {
    const body = parseJsonBody(event, 8192);
    const code = validateToken(body.code, "invalid_code");
    const nowSec = Math.floor(now() / 1000);

    let record;
    try {
      record = await consumeOAuthCode(repoCtx, sha256Hex(code));
    } catch (err) {
      if (err?.name === "ConditionalCheckFailedException") {
        throw new HttpError(400, "invalid_code", "Invalid or expired exchange code.");
      }
      throw err;
    }

    if (!record || record.expiresAt <= nowSec) {
      throw new HttpError(400, "invalid_code", "Invalid or expired exchange code.");
    }

    return json(
      200,
      {
        idToken: record.idToken,
        accessToken: record.accessToken,
        expiresIn: record.expiresIn,
      },
      frontendUrl
    );
  }

  return async function handler(event) {
    const routeKey = event?.routeKey;
    try {
      switch (routeKey) {
        case "GET /auth/github/start":
          return await handleStart();
        case "GET /auth/github/callback":
          try {
            return await handleCallback(event);
          } catch (err) {
            log("error", "github_callback_error", {
              errorName: err?.name ?? "Error",
            });
            return errorRedirect("github_login_failed");
          }
        case "POST /auth/github/exchange":
          return await handleExchange(event);
        default:
          return json(404, { error: "not_found", message: "Route not found." }, frontendUrl);
      }
    } catch (err) {
      if (err instanceof HttpError) {
        return json(err.status, { error: err.code, message: err.message }, frontendUrl);
      }
      log("error", "unhandled_github_oauth_error", {
        routeKey: routeKey ?? "unknown",
        errorName: err?.name ?? "Error",
      });
      return json(
        500,
        { error: "internal_error", message: "An internal error occurred." },
        frontendUrl
      );
    }
  };
}

let _default;

export const handler = async (event, context) => {
  _default ??= createGithubOAuthHandler(defaultGithubDeps());
  return _default(event, context);
};
