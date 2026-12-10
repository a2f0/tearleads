import {
  ApiRequestMetrics,
  getOrCreateDomainSyncCoordinator,
  LEGAL_TERMS_VERSION,
  type SessionContext,
  type Tearleads,
} from "@tearleads/client-sdk";
import type { ExecSqlClientLike } from "@tearleads/client-sdk/sqlite";
import { openLocalDatabase } from "../localDatabase";
import { createSdkHost } from "../sdkHost";
import { type RequestCount, requestCounts } from "./requestCounts";
import { requestTotals, settle } from "./settle";

/** Folders or notes created between waits for queued writes to settle. */
const CREATE_BATCH = 25;
const SETTLE_TIMEOUT_MS = 300_000;
const POLL_MS = 25;

export interface ReloadOutcome {
  /**
   * From building the SDK until the probe last saw a request start, run or
   * finish. It looks 25 ms after each time the sync coordinator is idle.
   */
  readonly settledMs: number;
  readonly requests: number;
  readonly byRoute: readonly RequestCount[];
}

/** The browser profile a reload keeps: its database and keyring. */
export interface ReloadProfile {
  /** Where the SDK sends its requests: the API, or a proxy in front of it. */
  readonly origin: string;
  /** The API's own origin, which the identity trusts whatever carries it. */
  readonly trustOrigin: string;
  readonly databaseId: string;
  readonly client: ExecSqlClientLike;
  /** The app derives this from its local keyring; it survives a reload. */
  readonly historyKey: Uint8Array;
}

export interface OpenedReloadSdk {
  readonly sdk: Tearleads;
  readonly metrics: ApiRequestMetrics;
}

/** Injected seams for unit testing registration, grow, and reload cleanup. */
export interface ReloadAccountServices {
  readonly openLocalDatabase?: typeof openLocalDatabase;
  readonly openSdk?: (profile: ReloadProfile) => OpenedReloadSdk;
  readonly waitIdle?: (sdk: Tearleads, timeoutMs?: number) => Promise<void>;
  readonly waitQuiet?: (
    opened: OpenedReloadSdk,
    quietMs: number,
    started?: number,
  ) => {
    readonly totals: () => ReturnType<typeof requestTotals>;
    readonly settled: Promise<number>;
  };
}

function defaultOpenSdk(profile: ReloadProfile): OpenedReloadSdk {
  const metrics = new ApiRequestMetrics();
  const sdk = createSdkHost(
    profile.origin,
    profile.databaseId,
    profile.client,
    {
      apiRequestMetrics: metrics,
      identityTrustDomain: profile.trustOrigin,
      // Stored principal history stays trusted across launches only under the
      // same key. A fresh copy per call: the SDK clears the key it is given.
      principalHistoryKeyProvider: async () => profile.historyKey.slice(),
    },
  );
  return { sdk, metrics };
}

async function waitUntil(check: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + SETTLE_TIMEOUT_MS;
  while (!check()) {
    if (performance.now() >= deadline)
      throw new Error(`Timed out waiting for ${what}.`);
    await Bun.sleep(POLL_MS);
  }
}

async function idle(
  sdk: Tearleads,
  timeoutMs = SETTLE_TIMEOUT_MS,
): Promise<void> {
  const coordinator = getOrCreateDomainSyncCoordinator(sdk.domainScope);
  if (!(await coordinator.waitForIdle({ timeoutMs })))
    throw new Error("Queued writes did not settle.");
}

/**
 * Waits for every create in a batch, then fails with the first failure, so
 * none is still writing when the account closes.
 */
async function allSettled<T>(work: readonly Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(work);
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

type DeviceFirstView = ReturnType<Tearleads["deviceFirst"]["open"]>["view"];

const runtimeFollowers = new WeakMap<Tearleads, () => void>();

/**
 * Keeps the view on the SDK's current runtime from here on, as the app's
 * provider binds it again whenever the runtime changes. A reloaded device
 * reads its user encryption keys from its database after startup, and a view
 * left on the runtime it was last given never has them: its sync lane stays
 * unready and nothing it creates is sent.
 */
function followRuntime(sdk: Tearleads, view: DeviceFirstView): void {
  runtimeFollowers.get(sdk)?.();
  runtimeFollowers.set(
    sdk,
    sdk.runtime.subscribe(() =>
      view.updateRuntime(sdk.containerContents.workflowRuntime()),
    ),
  );
}

function disposeSdk(sdk: Tearleads): void {
  runtimeFollowers.get(sdk)?.();
  runtimeFollowers.delete(sdk);
  sdk.dispose();
}

/** What the app restores from its own storage on a page load. */
interface Restored {
  readonly rootId: string;
  readonly keyPackage: Awaited<
    ReturnType<Tearleads["identity"]["exportKeyPackage"]>
  >;
  readonly session: SessionContext;
}

async function register(
  profile: ReloadProfile,
  local: { close(): void },
  openSdk: (profile: ReloadProfile) => OpenedReloadSdk,
) {
  let opened: OpenedReloadSdk | undefined;
  try {
    opened = openSdk(profile);
    const { sdk } = opened;
    await sdk.identity.generate();
    // The operator running the probe agrees to the terms for its accounts.
    const account = await sdk.session.registerIdentity({
      acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
    });
    if (!account || "status" in account)
      throw new Error("Registration failed.");
    if (!(await sdk.session.login(account.challenge)))
      throw new Error("Login failed.");
    const { containerStore, view } = sdk.deviceFirst.open();
    view.updateRuntime(sdk.containerContents.workflowRuntime());
    followRuntime(sdk, view);
    await waitUntil(() => containerStore.getSnapshot().ready, "the tree");
    const signedIn = sdk.session.snapshot;
    if (!signedIn.containerId) throw new Error("The session has no root.");
    const restored: Restored = {
      rootId: signedIn.containerId,
      keyPackage: await sdk.identity.exportKeyPackage(),
      session: {
        authToken: signedIn.authToken,
        containerId: signedIn.containerId,
        defaultOrganizationId: signedIn.defaultOrganizationId,
        isAuthenticated: true,
        organizationId: signedIn.organizationId,
        rootAcknowledgments: signedIn.rootAcknowledgments,
        userId: signedIn.userId,
      },
    };
    return { opened, restored };
  } catch (error) {
    if (opened) disposeSdk(opened.sdk);
    local.close();
    throw error;
  }
}

/** Waits until the SDK is idle and its requests have gone quiet. */
function defaultQuiet(
  { sdk, metrics }: OpenedReloadSdk,
  quietMs: number,
  started = performance.now(),
) {
  const totals = () =>
    requestTotals(metrics.getSnapshot, [null, sdk.identity.signingFingerprint]);
  return {
    totals,
    settled: settle({
      started,
      quietMs,
      timeoutMs: SETTLE_TIMEOUT_MS,
      idle: (remainingMs) => idle(sdk, remainingMs),
      totals,
    }),
  };
}

/**
 * The app's startup over an existing database, until it settles. `started`
 * is when the SDK was built.
 */
async function start(
  opened: OpenedReloadSdk,
  restored: Restored,
  quietMs: number,
  started: number,
  waitQuiet: NonNullable<ReloadAccountServices["waitQuiet"]>,
  ackDelayMs = 0,
): Promise<ReloadOutcome> {
  const { sdk } = opened;
  await sdk.identity.importKeyPackage(restored.keyPackage);
  // The app mounts the device-first view before it restores the session, so
  // the view sees sync prerequisites regained when it is next bound. That
  // regain is what arms the initial document probe and its backfill of
  // every known lane.
  const { view } = sdk.deviceFirst.open();
  sdk.session.setContext(restored.session);
  // The app's connection loop is asking for a socket by now. The regain's
  // backfill waits for that attempt, so the acknowledgement's catch-up
  // decides which lanes to list, as it does in the app.
  sdk.events.beginConnectAttempt();
  view.updateRuntime(sdk.containerContents.workflowRuntime());
  // The explorer shows the root after a reload.
  view.setActiveContainer(restored.rootId);
  if (ackDelayMs > 0) await Bun.sleep(ackDelayMs);
  // The interest acknowledgement starts the HTTP catch-up. The runtime
  // copies the connection state, so the view is bound again, as the app
  // binds it again when it renders the new state.
  sdk.events.setConnected(true);
  view.updateRuntime(sdk.containerContents.workflowRuntime());
  // The launch's binds above are in the app's order, which decides what the
  // startup requests are. Later changes bind as they come.
  followRuntime(sdk, view);
  const { totals, settled } = waitQuiet(opened, quietMs, started);
  const settledMs = await settled;
  const { total, endpoints } = totals();
  return {
    settledMs: Math.round(settledMs),
    requests: total,
    byRoute: requestCounts(endpoints),
  };
}

/** Creates folders under the root, as the explorer does, until there are `count`. */
async function createFolders(
  sdk: Tearleads,
  rootId: string,
  folders: string[],
  count: number,
  waitIdle: NonNullable<ReloadAccountServices["waitIdle"]>,
): Promise<void> {
  const tree = sdk.deviceFirst.open().containerStore;
  while (folders.length < count) {
    const first = folders.length;
    const batch = Math.min(CREATE_BATCH, count - first);
    const created = await allSettled(
      Array.from({ length: batch }, (_, offset) =>
        tree.createChild(rootId, `Folder ${first + offset + 1}`),
      ),
    );
    for (const folder of created) {
      if (!folder) throw new Error("Folder creation failed.");
      folders.push(folder.id);
    }
    await waitIdle(sdk);
  }
}

/** Creates one note as the app does, and syncs it. */
async function createNote(
  sdk: Tearleads,
  containerId: string,
  position: number,
): Promise<void> {
  const note = sdk.containerContents.documentLinks().openDocument({
    containerId,
    localId: crypto.randomUUID(),
    initialText: `Note ${position + 1}`,
  });
  if (
    !(await note.ensureInitialized()) ||
    !(await note.requestRemoteSyncAndWait())
  )
    throw new Error(`Note ${position + 1} did not sync.`);
}

async function createNotesRange(input: {
  readonly sdk: Tearleads;
  readonly folders: readonly string[];
  readonly start: number;
  readonly target: number;
  readonly perFolder: number;
  readonly waitIdle: NonNullable<ReloadAccountServices["waitIdle"]>;
}): Promise<number> {
  let created = input.start;
  while (created < input.target) {
    const first = created;
    const batch = Math.min(CREATE_BATCH, input.target - first);
    await allSettled(
      Array.from({ length: batch }, async (_, offset) => {
        const position = first + offset;
        const folder = input.folders[Math.floor(position / input.perFolder)];
        if (!folder) throw new Error("The note's folder is missing.");
        await createNote(input.sdk, folder, position);
      }),
    );
    created += batch;
    await input.waitIdle(input.sdk);
  }
  return created;
}

async function runPeerEdits(input: {
  readonly origin: string;
  readonly trustOrigin: string;
  readonly restored: Restored;
  readonly folderId: string;
  readonly startPosition: number;
  readonly count: number;
  readonly quietMs: number;
  readonly openDb: typeof openLocalDatabase;
  readonly openSdk: (profile: ReloadProfile) => OpenedReloadSdk;
  readonly waitIdle: NonNullable<ReloadAccountServices["waitIdle"]>;
  readonly waitQuiet: NonNullable<ReloadAccountServices["waitQuiet"]>;
}): Promise<void> {
  const peerDb = await input.openDb();
  let peerOpened: OpenedReloadSdk | undefined;
  try {
    peerOpened = input.openSdk({
      origin: input.origin,
      trustOrigin: input.trustOrigin,
      databaseId: crypto.randomUUID(),
      client: peerDb.client,
      historyKey: crypto.getRandomValues(new Uint8Array(32)),
    });
    const { sdk } = peerOpened;
    await sdk.identity.importKeyPackage(input.restored.keyPackage);
    // Another device signs in for itself, mounted first as the app is: its
    // sign-in enrolls the device key its writes are signed with, which the
    // first device's session cannot stand in for.
    const { view } = sdk.deviceFirst.open();
    if (!(await sdk.session.login()))
      throw new Error("The peer device could not sign in.");
    view.updateRuntime(sdk.containerContents.workflowRuntime());
    sdk.events.setConnected(true);
    view.updateRuntime(sdk.containerContents.workflowRuntime());
    followRuntime(sdk, view);
    await input.waitQuiet(peerOpened, input.quietMs).settled;
    for (let i = 0; i < input.count; i += 1) {
      await createNote(sdk, input.folderId, input.startPosition + i);
    }
    await input.waitIdle(sdk);
    await input.waitQuiet(peerOpened, input.quietMs).settled;
  } finally {
    if (peerOpened) disposeSdk(peerOpened.sdk);
    peerDb.close();
  }
}

/**
 * One registered account whose local database outlives each SDK instance,
 * as a browser profile outlives a page. A reload disposes the SDK and builds
 * a new one over the same database, then restores the identity and session
 * the app would restore from its own storage.
 */
export async function openReloadAccount(
  origin: string,
  quietMs: number,
  services: ReloadAccountServices = {},
  trustOrigin: string = origin,
) {
  const openDb = services.openLocalDatabase ?? openLocalDatabase;
  const openSdk = services.openSdk ?? defaultOpenSdk;
  const waitIdle = services.waitIdle ?? idle;
  const waitQuiet = services.waitQuiet ?? defaultQuiet;
  const local = await openDb();
  const profile: ReloadProfile = {
    origin,
    trustOrigin,
    databaseId: crypto.randomUUID(),
    client: local.client,
    historyKey: crypto.getRandomValues(new Uint8Array(32)),
  };
  const registered = await register(profile, local, openSdk);
  const { restored } = registered;
  // The running SDK; null between disposing one and building the next.
  let running: OpenedReloadSdk | null = registered.opened;
  const folders: string[] = [];
  let documents = 0;
  const current = () => {
    if (!running) throw new Error("No SDK is running.");
    return running;
  };

  return {
    folders: () => folders.length,
    /** Local SQLite statements so far, across every SDK instance. */
    localSql: () => ({ ...local.measurements }),
    /** Captures normalized local SQLite queries, EXPLAIN flags, and mutation holds. */
    captureSqlWindow: () => local.captureSqlWindow(),
    /**
     * Creates notes as the app does, `perFolder` to a folder under the root,
     * until the account holds `count`.
     */
    async grow(count: number, perFolder: number): Promise<void> {
      const { sdk } = current();
      await createFolders(
        sdk,
        restored.rootId,
        folders,
        Math.ceil(count / perFolder),
        waitIdle,
      );
      documents = await createNotesRange({
        sdk,
        folders,
        start: documents,
        target: count,
        perFolder,
        waitIdle,
      });
      // Nothing the creates started may spill into the next reload's counts.
      await waitQuiet(current(), quietMs).settled;
    },
    /**
     * Simulates another device creating `count` notes in existing folders so a
     * following reload measures incremental catch-up after remote changes.
     */
    async peerEdit(count: number): Promise<void> {
      if (count <= 0) return;
      await runPeerEdits({
        origin,
        trustOrigin,
        restored,
        folderId: folders[0] ?? restored.rootId,
        startPosition: documents,
        count,
        quietMs,
        openDb,
        openSdk,
        waitIdle,
        waitQuiet,
      });
      documents += count;
    },
    /** Disposes the running SDK and starts a new one, as a page load does. */
    async reload(options?: {
      readonly ackDelayMs?: number;
    }): Promise<ReloadOutcome> {
      disposeSdk(current().sdk);
      running = null;
      const started = performance.now();
      const opened = openSdk(profile);
      // Held before startup, so a failed reload's SDK is the one `close` disposes.
      running = opened;
      return await start(
        opened,
        restored,
        quietMs,
        started,
        waitQuiet,
        options?.ackDelayMs ?? 0,
      );
    },
    close(): void {
      if (running) disposeSdk(running.sdk);
      running = null;
      local.close();
    },
  };
}

export type ReloadAccount = Awaited<ReturnType<typeof openReloadAccount>>;
