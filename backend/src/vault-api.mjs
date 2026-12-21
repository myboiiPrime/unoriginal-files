import { randomUUID } from "node:crypto";
import {
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { loadVaultConfig } from "./lib/config.mjs";
import { getS3, getDdbDoc } from "./lib/clients.mjs";
import { HttpError } from "./lib/errors.mjs";
import { json, noContent, preflight, parseJsonBody, requireSub } from "./lib/http.mjs";
import {
  validateFileId,
  validateToken,
  sanitizeFileName,
  normalizeContentType,
  validateSize,
  resolvePresignTtl,
  contentDisposition,
  parseShareOptions,
} from "./lib/validation.mjs";
import { randomToken as defaultRandomToken, sha256Hex } from "./lib/crypto.mjs";
import {
  fileKey,
  shareKey,
  putFile,
  getFile,
  activateFile,
  listUserFiles,
  listItemsByFileId,
  deleteItemByKey,
  putShare,
  getShare,
  incrementShareDownload,
} from "./lib/repo.mjs";
import { log } from "./lib/log.mjs";

const PENDING_TTL_SECONDS = 3600;

function toFileSummary(item) {
  return {
    fileId: item.fileId,
    fileName: item.fileName,
    contentType: item.contentType,
    size: item.size,
    status: item.status,
    createdAt: item.createdAt,
    expiresAt: new Date(item.expiresAt * 1000).toISOString(),
  };
}

function isNoSuchKey(err) {
  return (
    err?.name === "NoSuchKey" ||
    err?.name === "NotFound" ||
    err?.$metadata?.httpStatusCode === 404
  );
}

function defaultVaultDeps() {
  return {
    config: loadVaultConfig(process.env),
    s3: getS3(),
    ddb: getDdbDoc(),
    presign: getSignedUrl,
    now: () => Date.now(),
    randomId: () => randomUUID(),
    randomToken: defaultRandomToken,
  };
}

export function createVaultHandler(deps) {
  const {
    config,
    s3,
    ddb,
    presign,
    now = () => Date.now(),
    randomId = () => randomUUID(),
    randomToken = defaultRandomToken,
  } = deps;

  const repoCtx = { ddb, tableName: config.tableName };
  const presignTtl = resolvePresignTtl(config.presignTtlSeconds);
  const frontendUrl = config.frontendUrl;

  async function handleUploadUrl(event) {
    const { sub } = requireSub(event);
    const body = parseJsonBody(event, 8192);
    const fileName = sanitizeFileName(body.fileName);
    const contentType = normalizeContentType(body.contentType);
    const size = validateSize(body.size, config.maxUploadBytes);

    const fileId = randomId();
    const objectKey = `uploads/${sub}/${fileId}`;
    const nowMs = now();
    const nowSec = Math.floor(nowMs / 1000);
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = nowSec + PENDING_TTL_SECONDS;

    await putFile(repoCtx, {
      ...fileKey(sub, fileId),
      GSI1PK: `FILE#${fileId}`,
      GSI1SK: `USER#${sub}`,
      entityType: "FILE",
      fileId,
      ownerSub: sub,
      fileName,
      contentType,
      size,
      objectKey,
      status: "PENDING",
      createdAt,
      expiresAt,
    });

    const uploadUrl = await presign(
      s3,
      new PutObjectCommand({
        Bucket: config.vaultBucket,
        Key: objectKey,
        ContentType: contentType,
        ContentLength: size,
      }),
      { expiresIn: presignTtl }
    );

    return json(
      201,
      {
        fileId,
        uploadUrl,
        method: "PUT",
        headers: { "Content-Type": contentType },
        expiresIn: presignTtl,
      },
      frontendUrl
    );
  }

  async function handleComplete(event) {
    const { sub } = requireSub(event);
    const fileId = validateFileId(event?.pathParameters?.fileId);
    const nowSec = Math.floor(now() / 1000);

    const item = await getFile(repoCtx, sub, fileId);
    if (!item || item.ownerSub !== sub || item.expiresAt <= nowSec) {
      throw new HttpError(404, "not_found", "File not found.");
    }
    if (item.status === "ACTIVE") {
      return json(200, toFileSummary(item), frontendUrl);
    }

    let head;
    try {
      head = await s3.send(
        new HeadObjectCommand({
          Bucket: config.vaultBucket,
          Key: item.objectKey,
        })
      );
    } catch {
      throw new HttpError(409, "not_uploaded", "File has not been uploaded.");
    }

    if (head?.ContentLength !== item.size) {
      try {
        await s3.send(
          new DeleteObjectCommand({
            Bucket: config.vaultBucket,
            Key: item.objectKey,
          })
        );
      } catch (delErr) {
        log("warn", "delete_after_size_mismatch_failed", {
          errorName: delErr?.name ?? "Error",
        });
      }
      throw new HttpError(
        409,
        "size_mismatch",
        "Uploaded file size does not match declared size."
      );
    }

    const newExpiresAt = nowSec + config.fileTtlDays * 86400;
    try {
      const updated = await activateFile(repoCtx, sub, fileId, newExpiresAt);
      return json(200, toFileSummary(updated), frontendUrl);
    } catch (err) {
      if (err?.name === "ConditionalCheckFailedException") {
        const current = await getFile(repoCtx, sub, fileId);
        if (current && current.ownerSub === sub && current.status === "ACTIVE") {
          return json(200, toFileSummary(current), frontendUrl);
        }
        throw new HttpError(404, "not_found", "File not found.");
      }
      throw err;
    }
  }

  async function handleListFiles(event) {
    const { sub } = requireSub(event);
    const nowSec = Math.floor(now() / 1000);
    const items = await listUserFiles(repoCtx, sub);
    const files = items
      .filter((item) => item.status === "ACTIVE" && item.expiresAt > nowSec)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map(toFileSummary);
    return json(200, { files }, frontendUrl);
  }

  async function handleDownloadUrl(event) {
    const { sub } = requireSub(event);
    const fileId = validateFileId(event?.pathParameters?.fileId);
    const nowSec = Math.floor(now() / 1000);

    const item = await getFile(repoCtx, sub, fileId);
    if (
      !item ||
      item.ownerSub !== sub ||
      item.status !== "ACTIVE" ||
      item.expiresAt <= nowSec
    ) {
      throw new HttpError(404, "not_found", "File not found.");
    }

    const downloadUrl = await presign(
      s3,
      new GetObjectCommand({
        Bucket: config.vaultBucket,
        Key: item.objectKey,
        ResponseContentDisposition: contentDisposition(item.fileName),
        ResponseContentType: item.contentType,
      }),
      { expiresIn: presignTtl }
    );

    return json(200, { downloadUrl, expiresIn: presignTtl }, frontendUrl);
  }

  async function handleDelete(event) {
    const { sub } = requireSub(event);
    const fileId = validateFileId(event?.pathParameters?.fileId);

    const item = await getFile(repoCtx, sub, fileId);
    if (!item || item.ownerSub !== sub) {
      throw new HttpError(404, "not_found", "File not found.");
    }

    try {
      await s3.send(
        new DeleteObjectCommand({
          Bucket: config.vaultBucket,
          Key: item.objectKey,
        })
      );
    } catch (err) {
      if (!isNoSuchKey(err)) {
        throw err;
      }
    }

    const related = await listItemsByFileId(repoCtx, fileId);
    const primary = fileKey(sub, fileId);
    let sawPrimary = false;
    for (const row of related) {
      if (row.PK === primary.PK && row.SK === primary.SK) {
        sawPrimary = true;
      }
      await deleteItemByKey(repoCtx, { PK: row.PK, SK: row.SK });
    }
    if (!sawPrimary) {
      await deleteItemByKey(repoCtx, primary);
    }

    return noContent(frontendUrl);
  }

  async function handleCreateShare(event) {
    const { sub } = requireSub(event);
    const fileId = validateFileId(event?.pathParameters?.fileId);
    const body = parseJsonBody(event, 8192);
    const { expiresInHours, maxDownloads } = parseShareOptions(body);
    const nowMs = now();
    const nowSec = Math.floor(nowMs / 1000);

    const item = await getFile(repoCtx, sub, fileId);
    if (
      !item ||
      item.ownerSub !== sub ||
      item.status !== "ACTIVE" ||
      item.expiresAt <= nowSec
    ) {
      throw new HttpError(404, "not_found", "File not found.");
    }

    const token = randomToken(32);
    const tokenHash = sha256Hex(token);
    const shareExpiresAt = Math.min(nowSec + expiresInHours * 3600, item.expiresAt);

    await putShare(repoCtx, {
      ...shareKey(tokenHash),
      GSI1PK: `FILE#${fileId}`,
      GSI1SK: `SHARE#${tokenHash}`,
      entityType: "SHARE",
      fileId,
      ownerSub: sub,
      objectKey: item.objectKey,
      fileName: item.fileName,
      contentType: item.contentType,
      size: item.size,
      maxDownloads,
      downloadCount: 0,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: shareExpiresAt,
    });

    return json(
      201,
      {
        shareToken: token,
        shareUrl: `${frontendUrl}/share.html#t=${token}`,
        expiresAt: new Date(shareExpiresAt * 1000).toISOString(),
        maxDownloads,
      },
      frontendUrl
    );
  }

  async function handleGetShare(event) {
    const token = validateToken(event?.pathParameters?.shareToken, "bad_request");
    const tokenHash = sha256Hex(token);
    const nowSec = Math.floor(now() / 1000);

    const share = await getShare(repoCtx, tokenHash);
    if (!share) {
      throw new HttpError(404, "not_found", "Share link not found.");
    }
    if (share.expiresAt <= nowSec || share.downloadCount >= share.maxDownloads) {
      throw new HttpError(410, "gone", "Share link has expired or reached its download limit.");
    }

    return json(
      200,
      {
        fileName: share.fileName,
        contentType: share.contentType,
        size: share.size,
        expiresAt: new Date(share.expiresAt * 1000).toISOString(),
        downloadsRemaining: share.maxDownloads - share.downloadCount,
      },
      frontendUrl
    );
  }

  async function handleDownloadShare(event) {
    const token = validateToken(event?.pathParameters?.shareToken, "bad_request");
    const tokenHash = sha256Hex(token);
    const nowSec = Math.floor(now() / 1000);

    let updated;
    try {
      updated = await incrementShareDownload(repoCtx, tokenHash, nowSec);
    } catch (err) {
      if (err?.name === "ConditionalCheckFailedException") {
        const existing = await getShare(repoCtx, tokenHash);
        if (!existing) {
          throw new HttpError(404, "not_found", "Share link not found.");
        }
        throw new HttpError(410, "gone", "Share link has expired or reached its download limit.");
      }
      throw err;
    }

    if (!updated) {
      throw new HttpError(404, "not_found", "Share link not found.");
    }

    const downloadUrl = await presign(
      s3,
      new GetObjectCommand({
        Bucket: config.vaultBucket,
        Key: updated.objectKey,
        ResponseContentDisposition: contentDisposition(updated.fileName),
        ResponseContentType: updated.contentType,
      }),
      { expiresIn: presignTtl }
    );

    return json(
      200,
      {
        downloadUrl,
        expiresIn: presignTtl,
        downloadsRemaining: Math.max(0, updated.maxDownloads - updated.downloadCount),
      },
      frontendUrl
    );
  }

  return async function handler(event) {
    try {
      const routeKey = event?.routeKey;
      switch (routeKey) {
        case "GET /health":
          return json(200, { status: "ok" }, frontendUrl);
        case "OPTIONS /{proxy+}":
          return preflight(frontendUrl);
        case "POST /files/upload-url":
          return await handleUploadUrl(event);
        case "POST /files/{fileId}/complete":
          return await handleComplete(event);
        case "GET /files":
          return await handleListFiles(event);
        case "GET /files/{fileId}/download-url":
          return await handleDownloadUrl(event);
        case "DELETE /files/{fileId}":
          return await handleDelete(event);
        case "POST /files/{fileId}/share":
          return await handleCreateShare(event);
        case "GET /shares/{shareToken}":
          return await handleGetShare(event);
        case "POST /shares/{shareToken}/download":
          return await handleDownloadShare(event);
        default:
          return json(404, { error: "not_found", message: "Route not found." }, frontendUrl);
      }
    } catch (err) {
      if (err instanceof HttpError) {
        return json(err.status, { error: err.code, message: err.message }, frontendUrl);
      }
      log("error", "unhandled_vault_error", {
        routeKey: event?.routeKey ?? "unknown",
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
  _default ??= createVaultHandler(defaultVaultDeps());
  return _default(event, context);
};
