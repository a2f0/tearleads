import { format } from "node:util";
import {
  createMemoryBlobStore,
  type DocumentProjectorDefinition,
  Tearleads,
  type TearleadsOptions,
} from "@tearleads/client-sdk";
import type { SeedSession } from "app/seed";
import { isOpfsInstallWarning, openLocalDatabase } from "./localDatabase";
import { TracingApiRequestMetrics, traceSyncLanes } from "./sdkTracing";
import type { RegisterSeedShutdown } from "./seedCommandLifetime";
import { commandLoginLifetime } from "./sessionLoginState";
import { type DerivedIdentity, deriveIdentity } from "./signingFingerprint";
import { openStore, type StoreRequest } from "./storage/openStore";
import { disabledTracer, type Tracer } from "./trace";

export interface CliSession extends SeedSession {
  readonly tracer: Tracer;
  readonly userId: string;
}

export interface SessionOptions {
  readonly documentProjectors?:
    | readonly DocumentProjectorDefinition[]
    | undefined;
  /**
   * When signing in with a saved identity, the fingerprint that key was filed
   * under. Refuses to open local data or sign in if the key derives another.
   */
  readonly expectedSigningFingerprint?: string | undefined;
  readonly registerShutdown?: RegisterSeedShutdown | undefined;
  readonly apiBaseUrl: string;
  readonly automaticSessionRenewal?: boolean | undefined;
  readonly verificationDeadline?: AbortSignal | undefined;
  readonly recoveryKey: string;
  /**
   * The store this session keeps its local data in between commands. Without
   * one it starts from an empty database in memory and leaves nothing behind.
   */
  readonly store?: StoreRequest | undefined;
  readonly tracer?: Tracer | undefined;
}

const CONSOLE_METHODS = ["debug", "error", "info", "log", "warn"] as const;

/**
 * While tracing, labels anything a dependency prints through `console` with
 * its method, so stray output shows where it came from. Returns the restore.
 */
function labelConsoleOutput(tracer: Tracer): () => void {
  if (!tracer.enabled) return () => undefined;
  const originals = CONSOLE_METHODS.map(
    (method) => [method, console[method]] as const,
  );
  for (const method of CONSOLE_METHODS) {
    console[method] = (...args: unknown[]) => {
      if (method === "warn" && isOpfsInstallWarning(args)) return;
      tracer.event(`console.${method}: ${format(...args)}`);
    };
  }
  return () => {
    for (const [method, original] of originals) console[method] = original;
  };
}

/** Thrown when the API refuses to sign in the identity behind a key. */
export class LoginRefusedError extends Error {
  constructor() {
    super(
      "The API refused to sign in with this recovery key. Check that the account exists on this target.",
    );
    this.name = "LoginRefusedError";
  }
}

function describeLoggedError(message: string | Error, cause: unknown): string {
  const text = message instanceof Error ? message.message : message;
  return cause instanceof Error ? `${text}: ${cause.message}` : text;
}

function failedRequests(sdk: Tearleads): string[] {
  const reported = sdk.apiRequests.getReportedFailures(
    sdk.identity.signingFingerprint,
  );
  return [...reported.entries()]
    .filter(([, count]) => count > 0)
    .sort(([left], [right]) => left.localeCompare(right, "en"))
    .map(([endpoint, count]) => `${endpoint} failed ${count} time(s)`);
}

async function revoke(sdk: Tearleads): Promise<boolean> {
  try {
    return await sdk.session.logoutRemote();
  } catch {
    return false;
  }
}

/**
 * Signs in as the identity derived from `recoveryKey`, runs `work`, then
 * revokes the session and closes its local data: the identity's store when
 * `store` names one, and otherwise a database in memory that is discarded.
 * A session that cannot be revoked fails the command, unless `work` already
 * failed.
 */
export async function withSession<T>(
  options: SessionOptions,
  work: (session: CliSession) => Promise<T>,
): Promise<T> {
  const tracer = options.tracer ?? disabledTracer;
  const restoreConsole = labelConsoleOutput(tracer);
  try {
    return await runSession({ ...options, tracer }, work);
  } finally {
    restoreConsole();
  }
}

async function signIn(
  sdk: Tearleads,
  tracer: Tracer,
  lifetime: ReturnType<typeof commandLoginLifetime>,
) {
  lifetime.send("starting");
  try {
    const signedIn = await tracer.span("sign in", () => sdk.session.login());
    lifetime.send(signedIn ? "accepted" : "unconfirmed");
    return signedIn;
  } catch (cause) {
    lifetime.send(sdk.session.isAuthenticated ? "accepted" : "unconfirmed");
    if (await lifetime.stop()) throw cause;
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`${reason}. A session may remain valid until expiry.`, {
      cause,
    });
  }
}

/** The SDK options that say where a session's local data lives. */
type LocalDataOptions = Pick<
  TearleadsOptions,
  "blobStore" | "blobStoreFactory" | "database" | "principalHistoryKeyProvider"
>;

interface LocalData {
  close(): void;
  /** Derived once when opening a persistent store; null for a database in memory. */
  readonly derivedIdentity: DerivedIdentity | null;
  readonly options: LocalDataOptions;
  /** The identity the store was opened for; null for a database in memory. */
  readonly signingFingerprint: string | null;
}

/**
 * Opens the session's local data: the store, named for the identity the
 * recovery key derives and so opened before the SDK exists, or a database in
 * memory.
 */
async function openLocalData(
  store: StoreRequest | undefined,
  recoveryKey: string,
  expectedSigningFingerprint: string | undefined,
  tracer: Tracer,
): Promise<LocalData> {
  if (!store) {
    const database = await tracer.span("open local database", () =>
      openLocalDatabase(),
    );
    return {
      close: database.close,
      derivedIdentity: null,
      options: {
        blobStoreFactory: () => createMemoryBlobStore(),
        database: { client: database.client, id: crypto.randomUUID() },
      },
      signingFingerprint: null,
    };
  }
  const derived = await tracer.span("derive keys from recovery key", () =>
    deriveIdentity(recoveryKey),
  );
  let opened: Awaited<ReturnType<typeof openStore>>;
  try {
    if (
      expectedSigningFingerprint !== undefined &&
      derived.signingFingerprint !== expectedSigningFingerprint
    ) {
      throw new Error(
        "The recovery key read for this command belongs to a different identity than the one selected.",
      );
    }
    opened = await tracer.span("open local store", () =>
      openStore(store, {
        signingFingerprint: derived.signingFingerprint,
        signingPrivateKey: derived.signingKeyPair.signingPrivateKey,
      }),
    );
  } catch (error) {
    derived.wipe();
    throw error;
  }
  return {
    close() {
      try {
        opened.close();
      } finally {
        // The store and session shared this derived key pair; nothing needs it now.
        derived.wipe();
      }
    },
    derivedIdentity: derived,
    options: {
      blobStore: opened.blobStore,
      database: { client: opened.client, id: crypto.randomUUID() },
      principalHistoryKeyProvider: opened.principalHistoryKeyProvider,
    },
    signingFingerprint: derived.signingFingerprint,
  };
}

/**
 * The store was named and keyed for the identity before the SDK derived it;
 * an SDK that derived another must not use that identity's store.
 */
function assertStoreIdentity(
  sdk: Tearleads,
  localData: LocalData,
  expectedSigningFingerprint: string | undefined,
): void {
  if (
    expectedSigningFingerprint !== undefined &&
    sdk.identity.signingFingerprint !== expectedSigningFingerprint
  ) {
    throw new Error(
      "The recovery key read for this command belongs to a different identity than the one selected.",
    );
  }
  if (
    localData.signingFingerprint !== null &&
    sdk.identity.signingFingerprint !== localData.signingFingerprint
  ) {
    throw new Error(
      "The local data opened for this command belongs to a different identity than the one it signed in as.",
    );
  }
}

async function loadSessionIdentity(
  sdk: Tearleads,
  localData: LocalData,
  recoveryKey: string,
  tracer: Tracer,
): Promise<void> {
  if (!localData.derivedIdentity) {
    await tracer.span("derive keys from recovery key", () =>
      sdk.identity.importSeedPhrase(recoveryKey),
    );
    return;
  }
  const {
    encapsulationKeyPair,
    seedPhrase,
    signingFingerprint,
    signingKeyPair,
  } = localData.derivedIdentity;
  await sdk.identity.setKeyPairs({
    encapsulationKeyPair,
    seedPhrase,
    signingFingerprint,
    signingKeyPair,
  });
}

async function runSession<T>(
  options: SessionOptions & { tracer: Tracer },
  work: (session: CliSession) => Promise<T>,
): Promise<T> {
  const localData = await openLocalData(
    options.store,
    options.recoveryKey,
    options.expectedSigningFingerprint,
    options.tracer,
  );
  // Whatever happens next, the store's lock goes back.
  try {
    return await runWithLocalData(options, localData, work);
  } finally {
    localData.close();
  }
}

async function runWithLocalData<T>(
  {
    apiBaseUrl,
    expectedSigningFingerprint,
    recoveryKey,
    tracer,
    documentProjectors,
    registerShutdown,
    automaticSessionRenewal,
    verificationDeadline,
  }: SessionOptions & { tracer: Tracer },
  localData: LocalData,
  work: (session: CliSession) => Promise<T>,
): Promise<T> {
  const loggedErrors: string[] = [];
  const lifetime = commandLoginLifetime(() => revoke(sdk));
  const sdk = new Tearleads({
    apiBaseUrl,
    apiRequestMetrics: new TracingApiRequestMetrics(
      tracer,
      () => lifetime.send("dispatch-verify"),
      () => lifetime.send("revoked"),
    ),
    streamingDownloads: true,
    verificationDeadline,
    requestSignal: lifetime.signal,
    automaticSessionRenewal:
      automaticSessionRenewal ?? !(registerShutdown || verificationDeadline),
    ...localData.options,
    documentProjectors,
    identityProvisioning: "manual",
    logger: {
      log: (message) => tracer.event(`sdk: ${message}`),
      logError: (message, cause) => {
        const described = describeLoggedError(message, cause);
        loggedErrors.push(described);
        tracer.event(`sdk error: ${described}`);
      },
    },
  });
  const recordExpectedSeedFailure: CliSession["recordExpectedSeedFailure"] = (
    reason,
  ) => {
    tracer.event(`expected seed failure: ${reason}`);
  };
  const assertNoFailures = () => {
    const problems = [...loggedErrors, ...failedRequests(sdk)];
    if (problems.length > 0) {
      throw new Error(
        `The API did not answer completely, so the result may be partial:\n  ${problems.join("\n  ")}`,
      );
    }
  };

  registerShutdown?.(lifetime.stop, lifetime.logoutStarted);
  let signedIn = false;
  try {
    await loadSessionIdentity(sdk, localData, recoveryKey, tracer);
    assertStoreIdentity(sdk, localData, expectedSigningFingerprint);
    if (lifetime.stopping()) throw new Error("Command interrupted.");
    signedIn = await signIn(sdk, tracer, lifetime);
    if (lifetime.stopping()) throw new Error("Command interrupted.");
    const userId = sdk.session.userId;
    if (!signedIn || !userId) {
      if (lifetime.outcomeUnknown())
        throw new Error(
          "The sign-in reply could not be confirmed. The API may have issued a session that remains valid until expiry.",
        );
      throw new LoginRefusedError();
    }
    const result = await work({
      assertNoFailures,
      recordExpectedSeedFailure,
      signal: lifetime.signal,
      sdk,
      tracer,
      traceSync: (targetSdk) => traceSyncLanes(targetSdk, tracer),
      userId,
    });
    signedIn = false;
    if (!(await tracer.span("revoke session", lifetime.stop))) {
      throw new Error(
        "Could not revoke this command's session on the API; it stays valid until it expires.",
      );
    }
    return result;
  } finally {
    if (signedIn) await lifetime.stop();
    sdk.dispose();
  }
}
