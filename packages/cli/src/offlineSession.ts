import { type BlobStore, Tearleads } from "@tearleads/client-sdk";
import type { ExecSql } from "@tearleads/client-sdk/sqlite";
import {
  generateIdentityKeyPairsFromSeedPhrase,
  toFingerprint,
} from "@tearleads/crypto";
import { openStore, type StoreRequest } from "./storage/openStore";
import { disabledTracer, type Tracer } from "./trace";

export interface OfflineStoreSession {
  readonly blobStore: BlobStore;
  readonly databaseId: string | null;
  readonly execSql: ExecSql;
  readonly sdk: Tearleads;
  readonly signingFingerprint: string;
}

export interface OfflineStoreSessionOptions {
  readonly apiBaseUrl: string;
  readonly expectedSigningFingerprint?: string | undefined;
  readonly recoveryKey: string;
  readonly store: StoreRequest;
  readonly tracer?: Tracer | undefined;
}

/**
 * Opens an identity's encrypted local persistent store and initializes a local
 * `Tearleads` client without signing in or contacting the API. Used for
 * offline backup export and local backup restore.
 */
export async function withOfflineStoreSession<T>(
  options: OfflineStoreSessionOptions,
  work: (session: OfflineStoreSession) => Promise<T>,
): Promise<T> {
  const tracer = options.tracer ?? disabledTracer;
  const { encapsulationKeyPair, signingKeyPair } =
    generateIdentityKeyPairsFromSeedPhrase(options.recoveryKey);
  encapsulationKeyPair.secretKey.fill(0);

  let signingFingerprint: string;
  let opened: Awaited<ReturnType<typeof openStore>>;
  try {
    signingFingerprint = await toFingerprint(signingKeyPair.signingPublicKey);
    if (
      options.expectedSigningFingerprint !== undefined &&
      signingFingerprint !== options.expectedSigningFingerprint
    ) {
      throw new Error(
        "The recovery key read for this command belongs to a different identity than the one selected.",
      );
    }
    opened = await tracer.span("open local store", () =>
      openStore(options.store, {
        signingFingerprint,
        signingPrivateKey: signingKeyPair.signingPrivateKey,
      }),
    );
  } catch (error) {
    signingKeyPair.signingPrivateKey.fill(0);
    throw error;
  }

  const databaseId = crypto.randomUUID();
  let sdk: Tearleads | undefined;
  try {
    sdk = new Tearleads({
      apiBaseUrl: options.apiBaseUrl,
      blobStore: opened.blobStore,
      database: { client: opened.client, id: databaseId },
      identityProvisioning: "manual",
      logger: {
        log: (message) => tracer.event(`sdk: ${message}`),
        logError: (message, cause) => {
          const text = message instanceof Error ? message.message : message;
          const suffix = cause instanceof Error ? `: ${cause.message}` : "";
          tracer.event(`sdk error: ${text}${suffix}`);
        },
      },
      principalHistoryKeyProvider: opened.principalHistoryKeyProvider,
    });
    const client = sdk;
    await tracer.span("derive keys from recovery key", () =>
      client.identity.importSeedPhrase(options.recoveryKey),
    );
    if (client.identity.signingFingerprint !== signingFingerprint) {
      throw new Error(
        "The local data opened for this command belongs to a different identity than the derived key.",
      );
    }
    const execSql = client.database.requireExecSql("Local backup / restore");
    return await work({
      blobStore: client.blobs.store,
      databaseId: client.database.id,
      execSql,
      sdk: client,
      signingFingerprint,
    });
  } finally {
    try {
      sdk?.dispose();
    } finally {
      try {
        opened.close();
      } finally {
        signingKeyPair.signingPrivateKey.fill(0);
      }
    }
  }
}
