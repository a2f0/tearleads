import { readEnvironmentValue } from "./environmentValues";

export { readEnvironmentValue };

/** The environment that names the S3 bucket blobs are stored in. */
export interface S3BlobStoreEnv {
  readonly BLOB_OBJECT_STORE?: string | undefined;
  readonly BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID?: string | undefined;
  readonly BLOB_OBJECT_STORE_S3_BUCKET?: string | undefined;
  readonly BLOB_OBJECT_STORE_S3_ENDPOINT?: string | undefined;
  readonly BLOB_OBJECT_STORE_S3_FORCE_PATH_STYLE?: string | undefined;
  readonly BLOB_OBJECT_STORE_S3_REGION?: string | undefined;
  readonly BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY?: string | undefined;
  readonly [key: string]: string | undefined;
}

export interface S3BlobStoreSettings {
  readonly bucket: string;
  readonly clientConfig: {
    readonly credentials?: {
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
    };
    readonly endpoint?: string;
    readonly forcePathStyle?: boolean;
    readonly region: string;
  };
}

function readBoolean(value: string | undefined): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "1" || value.toLowerCase() === "true") {
    return true;
  }
  if (value === "0" || value.toLowerCase() === "false") {
    return false;
  }

  throw new Error(`Invalid boolean environment value: ${value}`);
}

function readCredentials(env: S3BlobStoreEnv) {
  const accessKeyId = readEnvironmentValue(
    env,
    "BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID",
  );
  const secretAccessKey = readEnvironmentValue(
    env,
    "BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY",
  );
  if (!accessKeyId && !secretAccessKey) {
    return {};
  }
  if (!accessKeyId || !secretAccessKey) {
    throw new Error(
      "Both BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID and BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY are required when either is set",
    );
  }
  return { credentials: { accessKeyId, secretAccessKey } };
}

/**
 * Reads the bucket and how to reach it. `purpose` ends the message about a
 * missing setting: "to list blob store keys".
 */
export function readS3BlobStoreSettings(
  env: S3BlobStoreEnv,
  purpose: string,
): S3BlobStoreSettings {
  const required = (key: string): string => {
    const value = readEnvironmentValue(env, key);
    if (!value) {
      throw new Error(`${key} is required ${purpose}`);
    }
    return value;
  };
  const bucket = required("BLOB_OBJECT_STORE_S3_BUCKET");
  const region = required("BLOB_OBJECT_STORE_S3_REGION");
  const endpoint = readEnvironmentValue(env, "BLOB_OBJECT_STORE_S3_ENDPOINT");
  const forcePathStyle = readBoolean(
    readEnvironmentValue(env, "BLOB_OBJECT_STORE_S3_FORCE_PATH_STYLE"),
  );
  return {
    bucket,
    clientConfig: {
      region,
      ...(endpoint === undefined ? {} : { endpoint }),
      ...(forcePathStyle === undefined ? {} : { forcePathStyle }),
      ...readCredentials(env),
    },
  };
}
