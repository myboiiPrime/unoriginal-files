import { S3Client } from "@aws-sdk/client-s3";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { SSMClient } from "@aws-sdk/client-ssm";

let s3Client;
let ddbDocClient;
let cognitoClient;
let ssmClient;

export function getS3() {
  if (!s3Client) {
    s3Client = new S3Client({
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    });
  }
  return s3Client;
}

export function getDdbDoc() {
  if (!ddbDocClient) {
    const raw = new DynamoDBClient({});
    ddbDocClient = DynamoDBDocumentClient.from(raw, {
      marshallOptions: {
        removeUndefinedValues: true,
      },
    });
  }
  return ddbDocClient;
}

export function getCognito() {
  if (!cognitoClient) {
    cognitoClient = new CognitoIdentityProviderClient({});
  }
  return cognitoClient;
}

export function getSsm() {
  if (!ssmClient) {
    ssmClient = new SSMClient({});
  }
  return ssmClient;
}
