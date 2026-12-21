import {
  GetCommand,
  PutCommand,
  UpdateCommand,
  DeleteCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";

export function fileKey(sub, fileId) {
  return { PK: `USER#${sub}`, SK: `FILE#${fileId}` };
}

export function shareKey(tokenHash) {
  return { PK: `SHARE#${tokenHash}`, SK: "META" };
}

export function oauthStateKey(stateHash) {
  return { PK: `OAUTH_STATE#${stateHash}`, SK: "META" };
}

export function oauthCodeKey(codeHash) {
  return { PK: `OAUTH_CODE#${codeHash}`, SK: "META" };
}

export async function putFile({ ddb, tableName }, item) {
  await ddb.send(
    new PutCommand({
      TableName: tableName,
      Item: item,
    })
  );
}

export async function getFile({ ddb, tableName }, sub, fileId) {
  const res = await ddb.send(
    new GetCommand({
      TableName: tableName,
      Key: fileKey(sub, fileId),
    })
  );
  return res?.Item ?? null;
}

export async function activateFile({ ddb, tableName }, sub, fileId, expiresAt) {
  const res = await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: fileKey(sub, fileId),
      UpdateExpression: "SET #s = :active, expiresAt = :expiresAt",
      ConditionExpression: "#s = :pending",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: {
        ":active": "ACTIVE",
        ":pending": "PENDING",
        ":expiresAt": expiresAt,
      },
      ReturnValues: "ALL_NEW",
    })
  );
  return res?.Attributes ?? null;
}

export async function listUserFiles({ ddb, tableName }, sub) {
  const items = [];
  let exclusiveStartKey;
  do {
    const res = await ddb.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :skPrefix)",
        ExpressionAttributeValues: {
          ":pk": `USER#${sub}`,
          ":skPrefix": "FILE#",
        },
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      })
    );
    if (Array.isArray(res?.Items)) {
      items.push(...res.Items);
    }
    exclusiveStartKey = res?.LastEvaluatedKey;
  } while (exclusiveStartKey);
  return items;
}

export async function listItemsByFileId({ ddb, tableName }, fileId) {
  const items = [];
  let exclusiveStartKey;
  do {
    const res = await ddb.send(
      new QueryCommand({
        TableName: tableName,
        IndexName: "GSI1",
        KeyConditionExpression: "GSI1PK = :gpk",
        ExpressionAttributeValues: {
          ":gpk": `FILE#${fileId}`,
        },
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      })
    );
    if (Array.isArray(res?.Items)) {
      items.push(...res.Items);
    }
    exclusiveStartKey = res?.LastEvaluatedKey;
  } while (exclusiveStartKey);
  return items;
}

export async function deleteItemByKey({ ddb, tableName }, key) {
  await ddb.send(
    new DeleteCommand({
      TableName: tableName,
      Key: key,
    })
  );
}

export async function putShare({ ddb, tableName }, item) {
  await ddb.send(
    new PutCommand({
      TableName: tableName,
      Item: item,
    })
  );
}

export async function getShare({ ddb, tableName }, tokenHash) {
  const res = await ddb.send(
    new GetCommand({
      TableName: tableName,
      Key: shareKey(tokenHash),
    })
  );
  return res?.Item ?? null;
}

export async function incrementShareDownload({ ddb, tableName }, tokenHash, nowSec) {
  const res = await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: shareKey(tokenHash),
      UpdateExpression: "SET downloadCount = downloadCount + :one",
      ConditionExpression:
        "attribute_exists(PK) AND downloadCount < maxDownloads AND expiresAt > :now",
      ExpressionAttributeValues: {
        ":one": 1,
        ":now": nowSec,
      },
      ReturnValues: "ALL_NEW",
    })
  );
  return res?.Attributes ?? null;
}

export async function putOAuthState({ ddb, tableName }, stateHash, expiresAt) {
  await ddb.send(
    new PutCommand({
      TableName: tableName,
      Item: {
        ...oauthStateKey(stateHash),
        entityType: "OAUTH_STATE",
        expiresAt,
      },
    })
  );
}

export async function consumeOAuthState({ ddb, tableName }, stateHash) {
  const res = await ddb.send(
    new DeleteCommand({
      TableName: tableName,
      Key: oauthStateKey(stateHash),
      ConditionExpression: "attribute_exists(PK)",
      ReturnValues: "ALL_OLD",
    })
  );
  return res?.Attributes ?? null;
}

export async function putOAuthCode(
  { ddb, tableName },
  codeHash,
  { idToken, accessToken, expiresIn, expiresAt }
) {
  await ddb.send(
    new PutCommand({
      TableName: tableName,
      Item: {
        ...oauthCodeKey(codeHash),
        entityType: "OAUTH_CODE",
        idToken,
        accessToken,
        expiresIn,
        expiresAt,
      },
    })
  );
}

export async function consumeOAuthCode({ ddb, tableName }, codeHash) {
  const res = await ddb.send(
    new DeleteCommand({
      TableName: tableName,
      Key: oauthCodeKey(codeHash),
      ConditionExpression: "attribute_exists(PK)",
      ReturnValues: "ALL_OLD",
    })
  );
  return res?.Attributes ?? null;
}
