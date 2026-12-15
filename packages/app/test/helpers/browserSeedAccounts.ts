import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import type {
  RegisteredSeedAccount,
  SeedAccountHost,
  SeedAccountSession,
} from "@tearleads/app-domain/providers/seed/seedAccountHost";
import { throwIfSeedAborted } from "@tearleads/app-domain/providers/seed/seedSession";
import { PROVISIONED_SYSTEM_CONTAINER_SPECS } from "@tearleads/app-domain/provisionedSystemContainers";
import {
  createMemoryBlobStore,
  Tearleads,
  type UserDeviceDescriptor,
} from "@tearleads/client-sdk";
import type { ExecSqlClientLike } from "@tearleads/client-sdk/sqlite";
import { createLiveSeedSession } from "../../src/providers/seed/liveSeedSession";

/** The in-memory database one seed account's SDK uses, discarded on close. */
export interface SeedAccountDatabase {
  readonly client: ExecSqlClientLike;
  readonly id: string;
  close(): void;
}

export interface BrowserSeedAccountsOptions {
  /** The legal terms revision the person on this page agreed to. */
  readonly acceptedLegalTermsVersion: string;
  readonly apiBaseUrl: string;
  readonly detectDeviceDescriptor: () => Promise<UserDeviceDescriptor>;
  /** The app URL this page's own identity links name. */
  readonly identityLinkUrl: string;
  readonly log?: ((message: string) => void) | undefined;
  readonly openDatabase: () => Promise<SeedAccountDatabase>;
  /** The seed run's cancellation; a session still revokes after it fires. */
  readonly signal: AbortSignal;
}

const SEED_ACCOUNT_PEER_SCOPE = "seed-accounts";

/** The API signed in no account for this key, so the seed creates one. */
class SeedAccountLoginRefusedError extends Error {
  constructor() {
    super("The API refused to sign in a seed account.");
    this.name = "SeedAccountLoginRefusedError";
  }
}

function createSeedAccountSdk(
  options: BrowserSeedAccountsOptions,
  database: SeedAccountDatabase,
  registering: boolean,
): Tearleads {
  return new Tearleads({
    apiBaseUrl: options.apiBaseUrl,
    automaticSessionRenewal: false,
    blobStoreFactory: () => createMemoryBlobStore(),
    database: { client: database.client, id: database.id },
    documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
    identityProvisioning: "manual",
    logger: {
      log: (message) => options.log?.(`Seed account: ${message}`),
      logError: (message) =>
        options.log?.(`Seed account error: ${String(message)}`),
    },
    peerScope: SEED_ACCOUNT_PEER_SCOPE,
    ...(registering
      ? { provisionedSystemContainers: PROVISIONED_SYSTEM_CONTAINER_SPECS }
      : {}),
    requestSignal: options.signal,
  });
}

async function createAccount(
  options: BrowserSeedAccountsOptions,
  recoveryKey: string,
): Promise<void> {
  throwIfSeedAborted(options.signal);
  const database = await options.openDatabase();
  let sdk: Tearleads | undefined;
  try {
    sdk = createSeedAccountSdk(options, database, true);
    await sdk.identity.importSeedPhrase(recoveryKey);
    await sdk.session.bootstrapLocalRootContainer();
    throwIfSeedAborted(options.signal);
    const registered = await sdk.session.registerIdentity({
      acceptedLegalTermsVersion: options.acceptedLegalTermsVersion,
      deviceDescriptor: await options.detectDeviceDescriptor(),
    });
    throwIfSeedAborted(options.signal);
    if (!registered || "status" in registered) {
      throw new Error("The API did not register a seed account.");
    }
  } finally {
    sdk?.dispose();
    database.close();
  }
}

async function withSeedAccountSession<T>(
  options: BrowserSeedAccountsOptions,
  recoveryKey: string,
  work: (session: SeedAccountSession) => Promise<T>,
): Promise<T> {
  throwIfSeedAborted(options.signal);
  const database = await options.openDatabase();
  let sdk: Tearleads | undefined;
  let revoked = false;
  try {
    sdk = createSeedAccountSdk(options, database, false);
    await sdk.identity.importSeedPhrase(recoveryKey);
    throwIfSeedAborted(options.signal);
    const signedIn = await sdk.session.login();
    throwIfSeedAborted(options.signal);
    const userId = sdk.session.userId;
    if (!signedIn || !userId) throw new SeedAccountLoginRefusedError();
    const session = createLiveSeedSession({
      log: options.log,
      sdk,
      signal: options.signal,
    });
    const result = await work({ ...session, userId });
    revoked = true;
    if (!(await sdk.session.logoutRemote())) {
      throw new Error(
        "Could not revoke a seed account's session on the API; it stays valid until it expires.",
      );
    }
    return result;
  } finally {
    if (sdk && !revoked && sdk.session.isAuthenticated) {
      await sdk.session.logoutRemote().catch(() => false);
    }
    sdk?.dispose();
    database.close();
  }
}

async function readAccount({
  sdk,
  userId,
}: SeedAccountSession): Promise<Omit<RegisteredSeedAccount, "created">> {
  const { organizationId } = sdk.session;
  if (!organizationId) {
    throw new Error("The API did not return a seed account's organization.");
  }
  return { organizationId, userId };
}

/**
 * Test helper for derived seed accounts backed by an in-memory database.
 */
export function createBrowserSeedAccounts(
  options: BrowserSeedAccountsOptions,
): SeedAccountHost {
  const withSession = <T>(
    recoveryKey: string,
    work: (session: SeedAccountSession) => Promise<T>,
  ) => withSeedAccountSession(options, recoveryKey, work);
  return {
    identityLinkUrl: options.identityLinkUrl,
    async registerAccount(recoveryKey) {
      try {
        return {
          created: false,
          ...(await withSession(recoveryKey, readAccount)),
        };
      } catch (error) {
        if (!(error instanceof SeedAccountLoginRefusedError)) throw error;
      }
      await createAccount(options, recoveryKey);
      return {
        created: true,
        ...(await withSession(recoveryKey, readAccount)),
      };
    },
    withSession,
  };
}
