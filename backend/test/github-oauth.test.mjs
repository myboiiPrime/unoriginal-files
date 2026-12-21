import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createGithubOAuthHandler } from "../src/github-oauth.mjs";
import { loadGithubConfig } from "../src/lib/config.mjs";

const FRONTEND_URL = "https://d1234567890.cloudfront.net";
const API_BASE_URL = "https://abc1234567.execute-api.ap-south-1.amazonaws.com";
const TABLE_NAME = "unoriginal-files-vault";
const USER_POOL_ID = "ap-south-1_TestPool1";
const BROKER_CLIENT_ID = "broker-client-id-123";
const FIXED_NOW_MS = Date.UTC(2026, 11, 21, 12, 0, 0);

const STATE_TOKEN = "STATE_TOKEN_0123456789abcdefghijklmnopqrstu"; // 43 chars
const EXCHANGE_CODE = "EXCH_CODE_0123456789abcdefghijklmnopqrstuvw"; // 43 chars
const TEMP_PASSWORD_TOKEN = "PASS_TOKEN_0123456789abcdefghijklmnopqrstuv"; // 43 chars
const FAKE_ID_TOKEN = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.sig_id";
const FAKE_ACCESS_TOKEN = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.sig_access";

function sha256Hex(str) {
  return createHash("sha256").update(str, "utf8").digest("hex");
}

function createFakeDdb() {
  const store = new Map();
  const calls = [];
  function makeCondErr() {
    const err = new Error("ConditionalCheckFailedException");
    err.name = "ConditionalCheckFailedException";
    return err;
  }
  return {
    store,
    calls,
    async send(cmd) {
      const name = cmd.constructor.name;
      const input = cmd.input;
      calls.push({ name, input: structuredClone(input) });

      if (name === "PutCommand") {
        const item = structuredClone(input.Item);
        store.set(`${item.PK}\0${item.SK}`, item);
        return {};
      }
      if (name === "DeleteCommand") {
        const key = `${input.Key.PK}\0${input.Key.SK}`;
        const existing = store.get(key);
        if (input.ConditionExpression?.includes("attribute_exists(PK)") && !existing) {
          throw makeCondErr();
        }
        store.delete(key);
        return input.ReturnValues === "ALL_OLD" && existing
          ? { Attributes: structuredClone(existing) }
          : {};
      }
      throw new Error(`Unhandled DDB command: ${name}`);
    },
  };
}

function createFakeSsm() {
  const calls = [];
  return {
    calls,
    async send(cmd) {
      calls.push({ name: cmd.constructor.name, input: structuredClone(cmd.input) });
      if (cmd.input.Name === "/unoriginal-files/github/client_id") {
        return { Parameter: { Value: "gh-client-id-123" } };
      }
      if (cmd.input.Name === "/unoriginal-files/github/client_secret") {
        return { Parameter: { Value: "gh-client-secret-topsecret" } };
      }
      throw new Error(`Unexpected SSM parameter: ${cmd.input.Name}`);
    },
  };
}

function createFakeCognito({ existingUser = null, challengeName = null } = {}) {
  const calls = [];
  return {
    calls,
    async send(cmd) {
      const name = cmd.constructor.name;
      calls.push({ name, input: structuredClone(cmd.input) });

      if (name === "AdminGetUserCommand") {
        if (!existingUser) {
          const err = new Error("User does not exist.");
          err.name = "UserNotFoundException";
          throw err;
        }
        return existingUser;
      }
      if (name === "AdminCreateUserCommand") {
        return { User: { Username: cmd.input.Username } };
      }
      if (name === "AdminSetUserPasswordCommand") {
        return {};
      }
      if (name === "AdminInitiateAuthCommand") {
        if (challengeName) {
          return { ChallengeName: challengeName };
        }
        return {
          AuthenticationResult: {
            IdToken: FAKE_ID_TOKEN,
            AccessToken: FAKE_ACCESS_TOKEN,
            ExpiresIn: 3600,
          },
        };
      }
      throw new Error(`Unhandled Cognito command: ${name}`);
    },
  };
}

function createFakeFetch({
  accessToken = "gho_fake_github_access_token",
  user = { id: 987654 },
  emails = [{ email: "Alice@Example.com", primary: true, verified: true }],
} = {}) {
  const calls = [];
  return {
    calls,
    fetch: async (url, opts) => {
      calls.push({ url, opts });
      if (url === "https://github.com/login/oauth/access_token") {
        return { ok: true, json: async () => ({ access_token: accessToken }) };
      }
      if (url === "https://api.github.com/user") {
        return { ok: true, json: async () => user };
      }
      if (url === "https://api.github.com/user/emails") {
        return { ok: true, json: async () => emails };
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    },
  };
}

function createTestGithub(overrides = {}) {
  const ddb = overrides.ddb ?? createFakeDdb();
  const ssm = overrides.ssm ?? createFakeSsm();
  const cognito = overrides.cognito ?? createFakeCognito(overrides.cognitoOptions);
  const fakeFetch = overrides.fakeFetch ?? createFakeFetch(overrides.fetchOptions);
  let nowMs = overrides.nowMs ?? FIXED_NOW_MS;

  const tokens = [...(overrides.tokens ?? [STATE_TOKEN, TEMP_PASSWORD_TOKEN, EXCHANGE_CODE])];
  let tokenIdx = 0;

  const handler = createGithubOAuthHandler({
    config: {
      tableName: TABLE_NAME,
      frontendUrl: FRONTEND_URL,
      apiBaseUrl: API_BASE_URL,
      userPoolId: USER_POOL_ID,
      githubBrokerClientId: BROKER_CLIENT_ID,
      githubClientIdParam: "/unoriginal-files/github/client_id",
      githubClientSecretParam: "/unoriginal-files/github/client_secret",
      logLevel: "info",
    },
    ddb,
    cognito,
    ssm,
    fetch: fakeFetch.fetch,
    now: () => nowMs,
    randomToken: () => tokens[tokenIdx++] ?? EXCHANGE_CODE,
  });

  return {
    handler,
    ddb,
    ssm,
    cognito,
    fakeFetch,
    setNowMs(v) {
      nowMs = v;
    },
  };
}

describe("github-oauth (C1, C10-C13)", () => {
  it("C1: importing github-oauth.mjs with empty env does not throw", async () => {
    const mod = await import("../src/github-oauth.mjs");
    assert.equal(typeof mod.handler, "function");
    assert.equal(typeof mod.createGithubOAuthHandler, "function");
    assert.throws(() => loadGithubConfig({}), /Missing required environment variable/);
  });

  it("C10: GET /auth/github/start returns 302 to github.com with matching state and __Host-gh_state cookie", async () => {
    const { handler, ddb, ssm } = createTestGithub();
    const res = await handler({ routeKey: "GET /auth/github/start" });

    assert.equal(res.statusCode, 302);
    assert.equal(res.headers["Cache-Control"], "no-store");
    assert.equal(res.headers["X-Content-Type-Options"], "nosniff");

    const location = new URL(res.headers.Location);
    assert.equal(location.origin, "https://github.com");
    assert.equal(location.pathname, "/login/oauth/authorize");
    assert.equal(location.searchParams.get("client_id"), "gh-client-id-123");
    assert.equal(location.searchParams.get("redirect_uri"), `${API_BASE_URL}/auth/github/callback`);
    assert.equal(location.searchParams.get("scope"), "read:user user:email");
    assert.equal(location.searchParams.get("state"), STATE_TOKEN);
    assert.equal(location.searchParams.get("allow_signup"), "true");

    assert.ok(Array.isArray(res.cookies) && res.cookies.length === 1);
    const cookie = res.cookies[0];
    assert.ok(cookie.startsWith(`__Host-gh_state=${STATE_TOKEN};`));
    assert.ok(cookie.includes("Path=/"));
    assert.ok(cookie.includes("Secure"));
    assert.ok(cookie.includes("HttpOnly"));
    assert.ok(cookie.includes("SameSite=Lax"));
    assert.ok(cookie.includes("Max-Age=600"));

    // State stored hashed, never raw
    assert.ok(ddb.store.has(`OAUTH_STATE#${sha256Hex(STATE_TOKEN)}\0META`));
    assert.ok(!JSON.stringify(Array.from(ddb.store.values())).includes(STATE_TOKEN));

    // SSM cached on second call
    await handler({ routeKey: "GET /auth/github/start" });
    assert.equal(ssm.calls.length, 2, "Expected SSM credentials cached after first fetch");
  });

  it("C11: GET /auth/github/callback enforces cookie/state match, prevents replay, blocks account takeover, and succeeds without leaking tokens in Location", async () => {
    const capturedLogs = [];
    const origLog = console.log;
    console.log = (...args) => capturedLogs.push(args.join(" "));

    try {
      // 1) ?error=access_denied -> #github_error=access_denied
      const tErr = createTestGithub();
      const denied = await tErr.handler({
        routeKey: "GET /auth/github/callback",
        queryStringParameters: { error: "access_denied" },
      });
      assert.equal(denied.statusCode, 302);
      assert.equal(denied.headers.Location, `${FRONTEND_URL}/callback.html#github_error=access_denied`);
      assert.ok(denied.cookies[0].includes("Max-Age=0"));

      // 2) Mismatched cookie/state -> #github_error=invalid_state
      const mismatch = await tErr.handler({
        routeKey: "GET /auth/github/callback",
        queryStringParameters: { code: "gh-code", state: STATE_TOKEN },
        cookies: ["__Host-gh_state=WRONG_STATE_VALUE_0123456789abcdefghijklmno"],
      });
      assert.equal(mismatch.statusCode, 302);
      assert.equal(mismatch.headers.Location, `${FRONTEND_URL}/callback.html#github_error=invalid_state`);

      // 3) Existing Cognito user without matching custom:github_id -> #github_error=account_exists
      const tTakeover = createTestGithub({
        cognitoOptions: {
          existingUser: {
            Username: "alice@example.com",
            UserAttributes: [{ Name: "email", Value: "alice@example.com" }],
          },
        },
      });
      await tTakeover.handler({ routeKey: "GET /auth/github/start" });
      const takeoverRes = await tTakeover.handler({
        routeKey: "GET /auth/github/callback",
        queryStringParameters: { code: "gh-code-1", state: STATE_TOKEN },
        cookies: [`__Host-gh_state=${STATE_TOKEN}`],
      });
      assert.equal(takeoverRes.statusCode, 302);
      assert.equal(takeoverRes.headers.Location, `${FRONTEND_URL}/callback.html#github_error=account_exists`);

      // 4) No verified primary email -> #github_error=no_verified_email
      const tNoEmail = createTestGithub({
        fetchOptions: {
          emails: [{ email: "unverified@example.com", primary: true, verified: false }],
        },
      });
      await tNoEmail.handler({ routeKey: "GET /auth/github/start" });
      const noEmailRes = await tNoEmail.handler({
        routeKey: "GET /auth/github/callback",
        queryStringParameters: { code: "gh-code-2", state: STATE_TOKEN },
        cookies: [`__Host-gh_state=${STATE_TOKEN}`],
      });
      assert.equal(noEmailRes.headers.Location, `${FRONTEND_URL}/callback.html#github_error=no_verified_email`);

      // 5) Full success for new user + replay prevention
      const tOk = createTestGithub();
      await tOk.handler({ routeKey: "GET /auth/github/start" });
      const okRes = await tOk.handler({
        routeKey: "GET /auth/github/callback",
        queryStringParameters: { code: "gh-code-3", state: STATE_TOKEN },
        cookies: [`__Host-gh_state=${STATE_TOKEN}`],
      });
      assert.equal(okRes.statusCode, 302);
      assert.ok(okRes.cookies[0].includes("Max-Age=0"));
      const loc = okRes.headers.Location;
      assert.match(loc, new RegExp(`^${FRONTEND_URL.replace(/\./g, "\\.")}/callback\\.html#github_code=[A-Za-z0-9_-]{43}$`));
      assert.ok(!loc.includes("idToken") && !loc.includes("accessToken") && !loc.includes("eyJ"));

      // Verify Cognito AdminCreateUser called with lowercased email & custom:github_id
      const createCall = tOk.cognito.calls.find((c) => c.name === "AdminCreateUserCommand");
      assert.ok(createCall, "Expected AdminCreateUserCommand for new user");
      assert.equal(createCall.input.Username, "alice@example.com");
      assert.ok(
        createCall.input.UserAttributes.some((a) => a.Name === "custom:github_id" && a.Value === "987654")
      );

      // Replay with same state -> invalid_state
      const replayRes = await tOk.handler({
        routeKey: "GET /auth/github/callback",
        queryStringParameters: { code: "gh-code-3", state: STATE_TOKEN },
        cookies: [`__Host-gh_state=${STATE_TOKEN}`],
      });
      assert.equal(replayRes.statusCode, 302);
      assert.equal(replayRes.headers.Location, `${FRONTEND_URL}/callback.html#github_error=invalid_state`);
    } finally {
      console.log = origLog;
    }

    const joined = capturedLogs.join("\n");
    for (const secret of [FAKE_ID_TOKEN, FAKE_ACCESS_TOKEN, "gho_fake_github_access_token", "gh-client-secret-topsecret", EXCHANGE_CODE]) {
      assert.ok(!joined.includes(secret), `Console output leaked secret: ${secret}`);
    }
  });

  it("C12: POST /auth/github/exchange is single-use, enforces expiry, and validates format", async () => {
    const t = createTestGithub();
    await t.handler({ routeKey: "GET /auth/github/start" });
    const cbRes = await t.handler({
      routeKey: "GET /auth/github/callback",
      queryStringParameters: { code: "gh-code-4", state: STATE_TOKEN },
      cookies: [`__Host-gh_state=${STATE_TOKEN}`],
    });
    const issuedCode = cbRes.headers.Location.split("#github_code=")[1];
    assert.match(issuedCode, /^[A-Za-z0-9_-]{43}$/);

    // First exchange -> 200 with tokens
    const ex1 = await t.handler({
      routeKey: "POST /auth/github/exchange",
      body: JSON.stringify({ code: issuedCode }),
    });
    assert.equal(ex1.statusCode, 200);
    assert.equal(ex1.headers["Access-Control-Allow-Origin"], FRONTEND_URL);
    assert.equal(ex1.headers["Cache-Control"], "no-store");
    assert.deepEqual(JSON.parse(ex1.body), {
      idToken: FAKE_ID_TOKEN,
      accessToken: FAKE_ACCESS_TOKEN,
      expiresIn: 3600,
    });

    // Second exchange with same code -> 400 invalid_code
    const ex2 = await t.handler({
      routeKey: "POST /auth/github/exchange",
      body: JSON.stringify({ code: issuedCode }),
    });
    assert.equal(ex2.statusCode, 400);
    assert.equal(JSON.parse(ex2.body).error, "invalid_code");

    // Expired code -> 400 invalid_code
    const tExp = createTestGithub();
    await tExp.handler({ routeKey: "GET /auth/github/start" });
    const cbExp = await tExp.handler({
      routeKey: "GET /auth/github/callback",
      queryStringParameters: { code: "gh-code-5", state: STATE_TOKEN },
      cookies: [`__Host-gh_state=${STATE_TOKEN}`],
    });
    const expCode = cbExp.headers.Location.split("#github_code=")[1];
    tExp.setNowMs(FIXED_NOW_MS + 61_000);
    const exExpired = await tExp.handler({
      routeKey: "POST /auth/github/exchange",
      body: JSON.stringify({ code: expCode }),
    });
    assert.equal(exExpired.statusCode, 400);
    assert.equal(JSON.parse(exExpired.body).error, "invalid_code");

    // Bad format -> 400 invalid_code
    const exBad = await t.handler({
      routeKey: "POST /auth/github/exchange",
      body: JSON.stringify({ code: "short" }),
    });
    assert.equal(exBad.statusCode, 400);
    assert.equal(JSON.parse(exBad.body).error, "invalid_code");
  });
});
