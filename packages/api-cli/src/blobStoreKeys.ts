import {
  ListObjectsV2Command,
  type ListObjectsV2CommandInput,
  S3Client,
} from "@aws-sdk/client-s3";
import { readEnvironmentValue } from "@tearleads/api-shared/environment";
import {
  readS3BlobStoreSettings,
  type S3BlobStoreEnv,
  type S3BlobStoreSettings,
} from "@tearleads/api-shared/s3-settings";

interface ListS3BlobStoreKeysInput {
  readonly env?: S3BlobStoreEnv;
  readonly prefix?: string | undefined;
  readonly withSize?: boolean | undefined;
  readonly writeKey?: (key: string, size: number | undefined) => void;
}

export function readS3BlobStoreListKeysSettings(
  env: S3BlobStoreEnv = process.env,
): S3BlobStoreSettings {
  const objectStore = readEnvironmentValue(env, "BLOB_OBJECT_STORE");
  if (objectStore !== "s3") {
    throw new Error("BLOB_OBJECT_STORE must be s3 to list blob store keys");
  }

  return readS3BlobStoreSettings(env, "to list blob store keys");
}

export function formatBlobStoreKeyLine(
  key: string,
  size: number | undefined,
  withSize: boolean,
): string {
  return withSize ? `${size ?? ""}\t${key}` : key;
}

interface ListBlobStoreKeysArgs {
  readonly prefix: string | undefined;
  readonly withSize: boolean;
}

// Single pass so a literal "--with-size" passed as the --prefix value is kept
// as the prefix rather than stripped as the flag.
export function parseListBlobStoreKeysArgs(
  args: readonly string[],
): ListBlobStoreKeysArgs {
  let prefix: string | undefined;
  let withSize = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--prefix") {
      const nextArg = args[index + 1];
      if (nextArg === undefined) {
        throw new Error("--prefix requires a value");
      }
      prefix = nextArg;
      index += 1;
    } else if (arg?.startsWith("--prefix=")) {
      prefix = arg.slice("--prefix=".length);
    } else if (arg === "--with-size") {
      withSize = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { prefix, withSize };
}

function listObjectsInput(
  bucket: string,
  prefix: string | undefined,
  continuationToken: string | undefined,
): ListObjectsV2CommandInput {
  const input: ListObjectsV2CommandInput = { Bucket: bucket };
  if (prefix) {
    input.Prefix = prefix;
  }
  if (continuationToken) {
    input.ContinuationToken = continuationToken;
  }
  return input;
}

export async function listS3BlobStoreKeys({
  env = process.env,
  prefix,
  withSize = false,
  writeKey = (key, size) => {
    process.stdout.write(`${formatBlobStoreKeyLine(key, size, withSize)}\n`);
  },
}: ListS3BlobStoreKeysInput = {}): Promise<void> {
  const { bucket, clientConfig } = readS3BlobStoreListKeysSettings(env);
  const client = new S3Client(clientConfig);
  let continuationToken: string | undefined;

  do {
    const input = listObjectsInput(bucket, prefix, continuationToken);
    const response = await client.send(new ListObjectsV2Command(input));
    for (const object of response.Contents ?? []) {
      if (object.Key) {
        writeKey(object.Key, object.Size);
      }
    }

    continuationToken = response.IsTruncated
      ? response.NextContinuationToken
      : undefined;
    if (response.IsTruncated && !continuationToken) {
      throw new Error(
        "S3 list response was truncated without a continuation token",
      );
    }
  } while (continuationToken);
}
