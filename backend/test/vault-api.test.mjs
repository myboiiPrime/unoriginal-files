import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createVaultHandler } from "../src/vault-api.mjs";
import { log } from "../src/lib/log.mjs";
import { loadVaultConfig } from "../src/lib/config.mjs";

const FRONTEND_URL = "https://d1234567890.cloudfront.net";
const TABLE_NAME = "unoriginal-files-vault";
const VAULT_BUCKET = "unoriginal-files-vault-123456789012";
const FILE_ID_1 = "11111111-1111-4111-8111-111111111111";
const FILE_ID_2 = "22222222-2222-4222-8222-222222222222";
const SHARE_TOKEN_COMPACT = "AbCdEfGhIjKlMnOp"; // 16 base64url chars (12 random bytes)
const SHARE_TOKEN_LEGACY = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk012345"; // 43 base64url chars (32 random bytes)
const SHARE_TOKEN_1 = SHARE_TOKEN_LEGACY;
const FIXED_NOW_MS = Date.UTC(2026, 11, 21, 12, 0, 0); // 2026-12-21T12:00:00.000Z
const FIXED_NOW_SEC = Math.floor(FIXED_NOW_MS / 1000);

function sha256Hex(str) {
  return createHash("sha256").update(str, "utf8").digest("hex");
}

function makeJwtEvent(routeKey, { sub = "user-sub-1", email = "user@example.com", body, pathParameters, isBase64Encoded } = {}) {
  const event = {
    routeKey,
    requestContext: {
      authorizer: {
        jwt: {
          claims: sub ? { sub, email } : {},
        },
      },
    },
  };
  if (body !== undefined) {
    event.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  if (pathParameters !== undefined) {
    event.pathParameters = pathParameters;
  }
  if (isBase64Encoded !== undefined) {
    event.isBase64Encoded = isBase64Encoded;
  }
  return event;
}

function assertCommonCorsAndSecurityHeaders(res, { expectJsonContentType = true } = {}) {
  assert.equal(res.headers["Access-Control-Allow-Origin"], FRONTEND_URL);
  assert.equal(res.headers["Vary"], "Origin");
  assert.equal(res.headers["Cache-Control"], "no-store");
  assert.equal(res.headers["X-Content-Type-Options"], "nosniff");
  if (expectJsonContentType) {
    assert.equal(res.headers["Content-Type"], "application/json; charset=utf-8");
  }
}

/**
 * In-memory DynamoDB DocumentClient fake supporting PutCommand, GetCommand,
 * UpdateCommand, DeleteCommand, QueryCommand (PK+SK begins_with and GSI1).
 */
function createFakeDdb(initialItems = []) {
  const store = new Map();
  const calls = [];

  for (const item of initialItems) {
    store.set(`${item.PK}\0${item.SK}`, structuredClone(item));
  }

  function makeCondErr() {
    const err = new Error("The conditional request failed");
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

      if (name === "GetCommand") {
        const key = `${input.Key.PK}\0${input.Key.SK}`;
        const found = store.get(key);
        return found ? { Item: structuredClone(found) } : {};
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

      if (name === "UpdateCommand") {
        const key = `${input.Key.PK}\0${input.Key.SK}`;
        const existing = store.get(key);
        if (!existing) {
          throw makeCondErr();
        }

        // Activate file: "#s = :pending"
        if (input.ConditionExpression?.includes("#s = :pending")) {
          if (existing.status !== input.ExpressionAttributeValues[":pending"]) {
            throw makeCondErr();
          }
          existing.status = input.ExpressionAttributeValues[":active"];
          existing.expiresAt = input.ExpressionAttributeValues[":expiresAt"];
          store.set(key, existing);
          return { Attributes: structuredClone(existing) };
        }

        // Atomic share download increment
        if (input.ConditionExpression?.includes("downloadCount < maxDownloads")) {
          const nowVal = input.ExpressionAttributeValues[":now"];
          if (existing.downloadCount >= existing.maxDownloads || existing.expiresAt <= nowVal) {
            throw makeCondErr();
          }
          existing.downloadCount += input.ExpressionAttributeValues[":one"];
          store.set(key, existing);
          return { Attributes: structuredClone(existing) };
        }

        throw new Error(`Unhandled UpdateCommand condition: ${input.ConditionExpression}`);
      }

      if (name === "QueryCommand") {
        const all = Array.from(store.values());
        let matches = [];
        if (input.IndexName === "GSI1") {
          const gsi1pk =
            input.ExpressionAttributeValues[":gpk"] ??
            input.ExpressionAttributeValues[":gsi1pk"];
          matches = all.filter((i) => i.GSI1PK === gsi1pk);
        } else {
          const pk = input.ExpressionAttributeValues[":pk"];
          const prefix =
            input.ExpressionAttributeValues[":skPrefix"] ??
            input.ExpressionAttributeValues[":prefix"] ??
            "";
          matches = all.filter((i) => i.PK === pk && String(i.SK).startsWith(prefix));
        }

        // Optional pagination simulation if > 2 items and ExclusiveStartKey used
        const startIdx = input.ExclusiveStartKey?.idx ?? 0;
        const pageSize = 2;
        const slice = matches.slice(startIdx, startIdx + pageSize).map((i) => structuredClone(i));
        const nextIdx = startIdx + pageSize;
        return {
          Items: slice,
          ...(nextIdx < matches.length ? { LastEvaluatedKey: { idx: nextIdx } } : {}),
        };
      }

      throw new Error(`Unhandled DDB command: ${name}`);
    },
  };
}

function createFakeS3({ headResponses = new Map(), deleteErrors = new Map() } = {}) {
  const calls = [];
  return {
    calls,
    async send(cmd) {
      const name = cmd.constructor.name;
      const input = cmd.input;
      calls.push({ name, input: structuredClone(input) });

      if (name === "HeadObjectCommand") {
        const resp = headResponses.get(input.Key);
        if (!resp) {
          const err = new Error("Forbidden");
          err.name = "Forbidden";
          err.$metadata = { httpStatusCode: 403 };
          throw err;
        }
        if (resp instanceof Error) {
          throw resp;
        }
        return resp;
      }

      if (name === "DeleteObjectCommand") {
        const err = deleteErrors.get(input.Key);
        if (err) throw err;
        return {};
      }

      throw new Error(`Unhandled S3 command: ${name}`);
    },
  };
}

function createTestVault(overrides = {}) {
  const ddb = overrides.ddb ?? createFakeDdb(overrides.initialItems);
  const s3 = overrides.s3 ?? createFakeS3(overrides.s3Options);
  const presignCalls = [];
  const presign =
    overrides.presign ??
    (async (_client, command, opts) => {
      presignCalls.push({
        commandName: command.constructor.name,
        input: structuredClone(command.input),
        expiresIn: opts.expiresIn,
      });
      return `https://${VAULT_BUCKET}.s3.ap-south-1.amazonaws.com/${command.input.Key}?X-Amz-Signature=FAKE_SIG_SECRET`;
    });

  const config = {
    tableName: TABLE_NAME,
    vaultBucket: VAULT_BUCKET,
    frontendUrl: FRONTEND_URL,
    presignTtlSeconds: overrides.presignTtlSeconds ?? 60,
    maxUploadBytes: overrides.maxUploadBytes ?? 104857600,
    fileTtlDays: overrides.fileTtlDays ?? 7,
    logLevel: "info",
    ...(overrides.config ?? {}),
  };

  let nowMs = overrides.nowMs ?? FIXED_NOW_MS;
  const handler = createVaultHandler({
    config,
    s3,
    ddb,
    presign,
    now: () => nowMs,
    randomId: overrides.randomId ?? (() => FILE_ID_1),
    randomToken:
      overrides.randomToken ??
      ((bytes = 32) => (bytes === 12 ? SHARE_TOKEN_COMPACT : SHARE_TOKEN_LEGACY)),
  });

  return {
    handler,
    ddb,
    s3,
    presignCalls,
    setNowMs(v) {
      nowMs = v;
    },
  };
}

describe("vault-api (C1-C9, C13)", () => {
  it("C1: importing vault-api.mjs with empty env does not throw", async () => {
    const mod = await import("../src/vault-api.mjs");
    assert.equal(typeof mod.handler, "function");
    assert.equal(typeof mod.createVaultHandler, "function");
    assert.throws(() => loadVaultConfig({}), /Missing required environment variable/);
  });

  it("C2: GET /health and OPTIONS /{proxy+} return exact CORS & security headers", async () => {
    const { handler } = createTestVault();

    const health = await handler({ routeKey: "GET /health" });
    assert.equal(health.statusCode, 200);
    assertCommonCorsAndSecurityHeaders(health);
    assert.deepEqual(JSON.parse(health.body), { status: "ok" });

    const opt = await handler({ routeKey: "OPTIONS /{proxy+}" });
    assert.equal(opt.statusCode, 204);
    assertCommonCorsAndSecurityHeaders(opt, { expectJsonContentType: false });
    assert.equal(opt.headers["Access-Control-Allow-Methods"], "GET,POST,DELETE,OPTIONS");
    assert.equal(opt.headers["Access-Control-Allow-Headers"], "authorization,content-type");
    assert.equal(opt.headers["Access-Control-Max-Age"], "600");
    assert.equal(opt.body, "");
  });

  it("C3: JWT routes reject missing claims.sub with 401 unauthorized", async () => {
    const { handler } = createTestVault();
    const jwtRoutes = [
      { routeKey: "POST /files/upload-url", body: JSON.stringify({ fileName: "a.txt", contentType: "text/plain", size: 10 }) },
      { routeKey: "POST /files/{fileId}/complete", pathParameters: { fileId: FILE_ID_1 } },
      { routeKey: "GET /files" },
      { routeKey: "GET /files/{fileId}/download-url", pathParameters: { fileId: FILE_ID_1 } },
      { routeKey: "DELETE /files/{fileId}", pathParameters: { fileId: FILE_ID_1 } },
      { routeKey: "POST /files/{fileId}/share", pathParameters: { fileId: FILE_ID_1 }, body: "{}" },
    ];

    for (const evt of jwtRoutes) {
      const res = await handler(evt);
      assert.equal(res.statusCode, 401, `Expected 401 for ${evt.routeKey}`);
      assertCommonCorsAndSecurityHeaders(res);
      assert.equal(JSON.parse(res.body).error, "unauthorized");
    }
  });

  it("C4: POST /files/upload-url enforces 60s hard cap, validation, dangerous MIME rewrite, and 8192B body limit", async () => {
    // Hard cap even when PRESIGN_TTL_SECONDS is 3600
    const { handler, ddb, presignCalls } = createTestVault({ presignTtlSeconds: 3600 });

    const okRes = await handler(
      makeJwtEvent("POST /files/upload-url", {
        body: { fileName: "report.pdf", contentType: "application/pdf", size: 1234 },
      })
    );
    assert.equal(okRes.statusCode, 201);
    assertCommonCorsAndSecurityHeaders(okRes);
    const okBody = JSON.parse(okRes.body);
    assert.equal(okBody.fileId, FILE_ID_1);
    assert.equal(okBody.method, "PUT");
    assert.equal(okBody.expiresIn, 60);
    assert.deepEqual(okBody.headers, { "Content-Type": "application/pdf" });
    assert.equal(presignCalls.length, 1);
    assert.equal(presignCalls[0].commandName, "PutObjectCommand");
    assert.equal(presignCalls[0].expiresIn, 60);
    assert.equal(presignCalls[0].input.Key, `uploads/user-sub-1/${FILE_ID_1}`);
    assert.equal(presignCalls[0].input.ContentLength, 1234);

    // Check DDB item
    const stored = ddb.store.get(`USER#user-sub-1\0FILE#${FILE_ID_1}`);
    assert.equal(stored.status, "PENDING");
    assert.equal(stored.expiresAt, FIXED_NOW_SEC + 3600);
    assert.equal(stored.GSI1PK, `FILE#${FILE_ID_1}`);

    // Dangerous MIME types silently rewritten to application/octet-stream
    for (const dangerous of ["text/html", "image/svg+xml", "application/javascript", "TEXT/XML"]) {
      const res = await handler(
        makeJwtEvent("POST /files/upload-url", {
          body: { fileName: "evil.html", contentType: dangerous, size: 10 },
        })
      );
      assert.equal(res.statusCode, 201);
      assert.equal(JSON.parse(res.body).headers["Content-Type"], "application/octet-stream");
    }

    // Invalid fileName cases -> 400
    const badNames = ["../x", "a/b", "a\\b", ".", "..", "", "   ", "a".repeat(181), "bad\x00name.txt", "bad\nname.txt"];
    for (const fileName of badNames) {
      const res = await handler(
        makeJwtEvent("POST /files/upload-url", {
          body: { fileName, contentType: "text/plain", size: 10 },
        })
      );
      assert.equal(res.statusCode, 400, `Expected 400 for fileName=${JSON.stringify(fileName)}`);
      assert.equal(JSON.parse(res.body).error, "bad_request");
    }

    // Invalid size -> 400
    for (const size of [0, -1, 1.5, 104857601, "10"]) {
      const res = await handler(
        makeJwtEvent("POST /files/upload-url", {
          body: { fileName: "ok.txt", contentType: "text/plain", size },
        })
      );
      assert.equal(res.statusCode, 400, `Expected 400 for size=${JSON.stringify(size)}`);
    }

    // Body > 8192 bytes -> 413 payload_too_large (both UTF-8 and base64-encoded)
    const hugeUtf8 = JSON.stringify({ fileName: "a.txt", contentType: "text/plain", size: 1, pad: "x".repeat(8200) });
    const res413 = await handler(makeJwtEvent("POST /files/upload-url", { body: hugeUtf8 }));
    assert.equal(res413.statusCode, 413);
    assert.equal(JSON.parse(res413.body).error, "payload_too_large");

    const hugeB64 = Buffer.from(hugeUtf8, "utf8").toString("base64");
    const res413b64 = await handler(
      makeJwtEvent("POST /files/upload-url", { body: hugeB64, isBase64Encoded: true })
    );
    assert.equal(res413b64.statusCode, 413);
    assert.equal(JSON.parse(res413b64.body).error, "payload_too_large");
  });

  it("C5: POST /files/{fileId}/complete handles HeadObject error, size mismatch (+DeleteObject), success, idempotency, and other user 404", async () => {
    const pendingItem = {
      PK: "USER#user-sub-1",
      SK: `FILE#${FILE_ID_1}`,
      GSI1PK: `FILE#${FILE_ID_1}`,
      GSI1SK: "USER#user-sub-1",
      entityType: "FILE",
      fileId: FILE_ID_1,
      ownerSub: "user-sub-1",
      fileName: "doc.pdf",
      contentType: "application/pdf",
      size: 500,
      objectKey: `uploads/user-sub-1/${FILE_ID_1}`,
      status: "PENDING",
      createdAt: new Date(FIXED_NOW_MS).toISOString(),
      expiresAt: FIXED_NOW_SEC + 3600,
    };

    // 1) HeadObject throws (403) -> 409 not_uploaded
    const t1 = createTestVault({ initialItems: [pendingItem] });
    const notUploaded = await t1.handler(
      makeJwtEvent("POST /files/{fileId}/complete", { pathParameters: { fileId: FILE_ID_1 } })
    );
    assert.equal(notUploaded.statusCode, 409);
    assert.equal(JSON.parse(notUploaded.body).error, "not_uploaded");

    // 2) Size mismatch -> DeleteObject sent + 409 size_mismatch
    const t2 = createTestVault({
      initialItems: [pendingItem],
      s3Options: {
        headResponses: new Map([[pendingItem.objectKey, { ContentLength: 999 }]]),
      },
    });
    const mismatch = await t2.handler(
      makeJwtEvent("POST /files/{fileId}/complete", { pathParameters: { fileId: FILE_ID_1 } })
    );
    assert.equal(mismatch.statusCode, 409);
    assert.equal(JSON.parse(mismatch.body).error, "size_mismatch");
    assert.ok(
      t2.s3.calls.some(
        (c) => c.name === "DeleteObjectCommand" && c.input.Key === pendingItem.objectKey
      ),
      "Expected DeleteObjectCommand after size mismatch"
    );

    // 3) Other user -> 404
    const otherUser = await t2.handler(
      makeJwtEvent("POST /files/{fileId}/complete", {
        sub: "other-user",
        pathParameters: { fileId: FILE_ID_1 },
      })
    );
    assert.equal(otherUser.statusCode, 404);
    assert.equal(JSON.parse(otherUser.body).error, "not_found");

    // 4) Success -> 200 ACTIVE + idempotent second call
    const t3 = createTestVault({
      initialItems: [pendingItem],
      s3Options: {
        headResponses: new Map([[pendingItem.objectKey, { ContentLength: 500 }]]),
      },
    });
    const ok = await t3.handler(
      makeJwtEvent("POST /files/{fileId}/complete", { pathParameters: { fileId: FILE_ID_1 } })
    );
    assert.equal(ok.statusCode, 200);
    const body = JSON.parse(ok.body);
    assert.equal(body.status, "ACTIVE");
    assert.equal(body.expiresAt, new Date((FIXED_NOW_SEC + 7 * 86400) * 1000).toISOString());

    const idem = await t3.handler(
      makeJwtEvent("POST /files/{fileId}/complete", { pathParameters: { fileId: FILE_ID_1 } })
    );
    assert.equal(idem.statusCode, 200);
    assert.equal(JSON.parse(idem.body).status, "ACTIVE");
  });

  it("C6: GET /files paginates, filters ACTIVE & unexpired for caller only, sorts desc, returns ISO dates", async () => {
    const items = [
      {
        PK: "USER#user-sub-1",
        SK: `FILE#${FILE_ID_1}`,
        fileId: FILE_ID_1,
        ownerSub: "user-sub-1",
        fileName: "older.txt",
        contentType: "text/plain",
        size: 10,
        status: "ACTIVE",
        createdAt: "2026-12-20T10:00:00.000Z",
        expiresAt: FIXED_NOW_SEC + 1000,
      },
      {
        PK: "USER#user-sub-1",
        SK: `FILE#${FILE_ID_2}`,
        fileId: FILE_ID_2,
        ownerSub: "user-sub-1",
        fileName: "newer.txt",
        contentType: "text/plain",
        size: 20,
        status: "ACTIVE",
        createdAt: "2026-12-21T10:00:00.000Z",
        expiresAt: FIXED_NOW_SEC + 2000,
      },
      {
        PK: "USER#user-sub-1",
        SK: "FILE#33333333-3333-4333-8333-333333333333",
        fileId: "33333333-3333-4333-8333-333333333333",
        ownerSub: "user-sub-1",
        fileName: "pending.txt",
        contentType: "text/plain",
        size: 30,
        status: "PENDING",
        createdAt: "2026-12-21T11:00:00.000Z",
        expiresAt: FIXED_NOW_SEC + 3000,
      },
      {
        PK: "USER#user-sub-1",
        SK: "FILE#44444444-4444-4444-8444-444444444444",
        fileId: "44444444-4444-4444-8444-444444444444",
        ownerSub: "user-sub-1",
        fileName: "expired.txt",
        contentType: "text/plain",
        size: 40,
        status: "ACTIVE",
        createdAt: "2026-12-21T11:30:00.000Z",
        expiresAt: FIXED_NOW_SEC - 1,
      },
      {
        PK: "USER#other-user",
        SK: "FILE#55555555-5555-4555-8555-555555555555",
        fileId: "55555555-5555-4555-8555-555555555555",
        ownerSub: "other-user",
        fileName: "secret.txt",
        contentType: "text/plain",
        size: 50,
        status: "ACTIVE",
        createdAt: "2026-12-21T11:45:00.000Z",
        expiresAt: FIXED_NOW_SEC + 5000,
      },
    ];

    const { handler } = createTestVault({ initialItems: items });
    const res = await handler(makeJwtEvent("GET /files"));
    assert.equal(res.statusCode, 200);
    const { files } = JSON.parse(res.body);
    assert.equal(files.length, 2);
    assert.equal(files[0].fileName, "newer.txt");
    assert.equal(files[1].fileName, "older.txt");
    assert.match(files[0].expiresAt, /^\d{4}-\d{2}-\d{2}T.*Z$/);
  });

  it("C7: GET /files/{fileId}/download-url returns attachment disposition and 60s expiresIn", async () => {
    const activeItem = {
      PK: "USER#user-sub-1",
      SK: `FILE#${FILE_ID_1}`,
      fileId: FILE_ID_1,
      ownerSub: "user-sub-1",
      fileName: 'my "report" café.pdf',
      contentType: "application/pdf",
      size: 123,
      objectKey: `uploads/user-sub-1/${FILE_ID_1}`,
      status: "ACTIVE",
      createdAt: new Date(FIXED_NOW_MS).toISOString(),
      expiresAt: FIXED_NOW_SEC + 3600,
    };

    const { handler, presignCalls } = createTestVault({ initialItems: [activeItem] });
    const res = await handler(
      makeJwtEvent("GET /files/{fileId}/download-url", { pathParameters: { fileId: FILE_ID_1 } })
    );
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.expiresIn, 60);
    assert.ok(body.downloadUrl.startsWith("https://"));
    assert.equal(presignCalls.length, 1);
    assert.equal(presignCalls[0].commandName, "GetObjectCommand");
    assert.equal(presignCalls[0].expiresIn, 60);
    assert.ok(presignCalls[0].input.ResponseContentDisposition.startsWith("attachment;"));
    assert.equal(presignCalls[0].input.ResponseContentType, "application/pdf");
  });

  it("C8: DELETE /files/{fileId} deletes S3 object and file + all GSI1 share items", async () => {
    const fileItem = {
      PK: "USER#user-sub-1",
      SK: `FILE#${FILE_ID_1}`,
      GSI1PK: `FILE#${FILE_ID_1}`,
      GSI1SK: "USER#user-sub-1",
      fileId: FILE_ID_1,
      ownerSub: "user-sub-1",
      objectKey: `uploads/user-sub-1/${FILE_ID_1}`,
      status: "ACTIVE",
      expiresAt: FIXED_NOW_SEC + 3600,
    };
    const share1 = {
      PK: `SHARE#${sha256Hex(SHARE_TOKEN_1)}`,
      SK: "META",
      GSI1PK: `FILE#${FILE_ID_1}`,
      GSI1SK: `SHARE#${sha256Hex(SHARE_TOKEN_1)}`,
      fileId: FILE_ID_1,
    };
    const share2 = {
      PK: `SHARE#${sha256Hex("b".repeat(43))}`,
      SK: "META",
      GSI1PK: `FILE#${FILE_ID_1}`,
      GSI1SK: `SHARE#${sha256Hex("b".repeat(43))}`,
      fileId: FILE_ID_1,
    };

    const { handler, ddb, s3 } = createTestVault({ initialItems: [fileItem, share1, share2] });
    const res = await handler(
      makeJwtEvent("DELETE /files/{fileId}", { pathParameters: { fileId: FILE_ID_1 } })
    );
    assert.equal(res.statusCode, 204);
    assertCommonCorsAndSecurityHeaders(res, { expectJsonContentType: false });
    assert.equal(res.body, "");
    assert.ok(s3.calls.some((c) => c.name === "DeleteObjectCommand" && c.input.Key === fileItem.objectKey));
    assert.equal(ddb.store.size, 0, "Expected file and both shares deleted from DDB");
  });

  it("C9: share create hashes token, caps expiry, GET 200/404/410, POST download atomic increment & 410/404", async () => {
    const fileExpiresAt = FIXED_NOW_SEC + 7200; // 2 hours
    const activeItem = {
      PK: "USER#user-sub-1",
      SK: `FILE#${FILE_ID_1}`,
      GSI1PK: `FILE#${FILE_ID_1}`,
      GSI1SK: "USER#user-sub-1",
      fileId: FILE_ID_1,
      ownerSub: "user-sub-1",
      fileName: "shared.pdf",
      contentType: "application/pdf",
      size: 2048,
      objectKey: `uploads/user-sub-1/${FILE_ID_1}`,
      status: "ACTIVE",
      createdAt: new Date(FIXED_NOW_MS).toISOString(),
      expiresAt: fileExpiresAt,
    };

    const { handler, ddb, setNowMs } = createTestVault({ initialItems: [activeItem] });

    // Create share requesting 168h -> capped at file expiry (2h)
    const createRes = await handler(
      makeJwtEvent("POST /files/{fileId}/share", {
        pathParameters: { fileId: FILE_ID_1 },
        body: { expiresInHours: 168, maxDownloads: 2 },
      })
    );
    assert.equal(createRes.statusCode, 201);
    const created = JSON.parse(createRes.body);
    assert.match(created.shareToken, /^[A-Za-z0-9_-]{16}$/);
    assert.equal(created.shareUrl, `${FRONTEND_URL}/s#${created.shareToken}`);
    assert.equal(created.expiresAt, new Date(fileExpiresAt * 1000).toISOString());
    assert.equal(created.maxDownloads, 2);

    // Raw token must NOT appear in any stored DDB item
    const expectedPk = `SHARE#${sha256Hex(created.shareToken)}`;
    const storedShare = ddb.store.get(`${expectedPk}\0META`);
    assert.ok(storedShare, "Expected share stored under SHARE#<sha256hex>");
    assert.ok(
      !JSON.stringify(Array.from(ddb.store.values())).includes(created.shareToken),
      "Raw shareToken must never be stored in DynamoDB"
    );

    // GET /shares/{shareToken} -> 200
    const get1 = await handler({
      routeKey: "GET /shares/{shareToken}",
      pathParameters: { shareToken: created.shareToken },
    });
    assert.equal(get1.statusCode, 200);
    assert.equal(JSON.parse(get1.body).downloadsRemaining, 2);

    // GET missing -> 404
    const missingToken = "z".repeat(43);
    const get404 = await handler({
      routeKey: "GET /shares/{shareToken}",
      pathParameters: { shareToken: missingToken },
    });
    assert.equal(get404.statusCode, 404);

    // POST download missing -> 404
    const dl404 = await handler({
      routeKey: "POST /shares/{shareToken}/download",
      pathParameters: { shareToken: missingToken },
    });
    assert.equal(dl404.statusCode, 404);

    // POST download #1 -> 200, downloadsRemaining=1
    const dl1 = await handler({
      routeKey: "POST /shares/{shareToken}/download",
      pathParameters: { shareToken: created.shareToken },
    });
    assert.equal(dl1.statusCode, 200);
    assert.equal(JSON.parse(dl1.body).downloadsRemaining, 1);

    // POST download #2 -> 200, downloadsRemaining=0
    const dl2 = await handler({
      routeKey: "POST /shares/{shareToken}/download",
      pathParameters: { shareToken: created.shareToken },
    });
    assert.equal(dl2.statusCode, 200);
    assert.equal(JSON.parse(dl2.body).downloadsRemaining, 0);

    // POST download #3 (exhausted) -> 410 gone
    const dl3 = await handler({
      routeKey: "POST /shares/{shareToken}/download",
      pathParameters: { shareToken: created.shareToken },
    });
    assert.equal(dl3.statusCode, 410);
    assert.equal(JSON.parse(dl3.body).error, "gone");

    // GET exhausted -> 410 gone
    const get410 = await handler({
      routeKey: "GET /shares/{shareToken}",
      pathParameters: { shareToken: created.shareToken },
    });
    assert.equal(get410.statusCode, 410);

    // Expired share -> 410
    setNowMs((fileExpiresAt + 10) * 1000);
    const getExpired = await handler({
      routeKey: "GET /shares/{shareToken}",
      pathParameters: { shareToken: created.shareToken },
    });
    assert.equal(getExpired.statusCode, 410);

    // Backward compatibility: legacy 43-char share token works for GET and POST download
    setNowMs(FIXED_NOW_MS);
    const legacyHash = sha256Hex(SHARE_TOKEN_LEGACY);
    ddb.store.set(`SHARE#${legacyHash}\0META`, {
      PK: `SHARE#${legacyHash}`,
      SK: "META",
      GSI1PK: `FILE#${FILE_ID_1}`,
      GSI1SK: `SHARE#${legacyHash}`,
      entityType: "SHARE",
      fileId: FILE_ID_1,
      ownerSub: "user-sub-1",
      objectKey: activeItem.objectKey,
      fileName: activeItem.fileName,
      contentType: activeItem.contentType,
      size: activeItem.size,
      maxDownloads: 3,
      downloadCount: 0,
      createdAt: new Date(FIXED_NOW_MS).toISOString(),
      expiresAt: fileExpiresAt,
    });

    const getLegacy = await handler({
      routeKey: "GET /shares/{shareToken}",
      pathParameters: { shareToken: SHARE_TOKEN_LEGACY },
    });
    assert.equal(getLegacy.statusCode, 200);
    assert.equal(JSON.parse(getLegacy.body).downloadsRemaining, 3);

    const dlLegacy = await handler({
      routeKey: "POST /shares/{shareToken}/download",
      pathParameters: { shareToken: SHARE_TOKEN_LEGACY },
    });
    assert.equal(dlLegacy.statusCode, 200);
    assert.equal(JSON.parse(dlLegacy.body).downloadsRemaining, 2);

    // Invalid share token lengths (15, 17, 42, 44 chars) -> 400 bad_request
    for (const badToken of ["a".repeat(15), "a".repeat(17), "a".repeat(42), "a".repeat(44)]) {
      const badGet = await handler({
        routeKey: "GET /shares/{shareToken}",
        pathParameters: { shareToken: badToken },
      });
      assert.equal(badGet.statusCode, 400, `Expected 400 for GET badToken length=${badToken.length}`);
      assert.equal(JSON.parse(badGet.body).error, "bad_request");

      const badDl = await handler({
        routeKey: "POST /shares/{shareToken}/download",
        pathParameters: { shareToken: badToken },
      });
      assert.equal(badDl.statusCode, 400, `Expected 400 for POST badToken length=${badToken.length}`);
      assert.equal(JSON.parse(badDl.body).error, "bad_request");
    }
  });

  it("C13: log() redacts sensitive keys and unhandled errors never leak AWS details or secrets", async () => {
    const captured = [];
    const origLog = console.log;
    console.log = (...args) => captured.push(args.join(" "));
    try {
      log("info", "test_redaction", {
        idToken: "eyJ_SECRET_ID_TOKEN",
        authorization: "Bearer SECRET_AUTH",
        clientSecret: "SUPER_SECRET",
        password: "MY_PASSWORD",
        uploadUrl: "https://bucket.s3.amazonaws.com/key?X-Amz-Signature=SIG",
        code: "EXCHANGE_CODE_SECRET",
        cookie: "__Host-gh_state=COOKIE_SECRET",
        safeField: "visible",
      });

      // Trigger an unhandled 500 error in vault handler
      const failingDdb = {
        async send() {
          throw new Error("Sensitive AWS SDK internal error with secret=XYZ");
        },
      };
      const { handler } = createTestVault({ ddb: failingDdb });
      const res = await handler(makeJwtEvent("GET /files"));
      assert.equal(res.statusCode, 500);
      assert.deepEqual(JSON.parse(res.body), {
        error: "internal_error",
        message: "An internal error occurred.",
      });
    } finally {
      console.log = origLog;
    }

    const joined = captured.join("\n");
    for (const secret of [
      "eyJ_SECRET_ID_TOKEN",
      "SECRET_AUTH",
      "SUPER_SECRET",
      "MY_PASSWORD",
      "X-Amz-Signature=SIG",
      "EXCHANGE_CODE_SECRET",
      "COOKIE_SECRET",
      "secret=XYZ",
    ]) {
      assert.ok(!joined.includes(secret), `Console output leaked secret: ${secret}`);
    }
    assert.ok(joined.includes('"safeField":"visible"'));
    assert.ok(joined.includes('"[REDACTED]"'));
  });
});
