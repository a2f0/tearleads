import {
  type ContainerContentsStore,
  createMemoryBlobStore,
  type DeviceFirstContainerContents,
  getOrCreateDomainSyncCoordinator,
  LEGAL_TERMS_VERSION,
  type SessionContext,
  Tearleads,
} from "@tearleads/client-sdk";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  type QueuedDocumentUpdate,
  queueRelayedDocumentUpdate,
  readQueuedDocumentUpdates,
} from "./relayedUpdate";
import { DeviceTransport } from "./transport";
import { until } from "./until";

export type DeviceKeys = Parameters<Tearleads["identity"]["setKeyPairs"]>[0];

type DeviceDatabase = Awaited<ReturnType<typeof createTestExecSql>>;

/** One `logError` report from the SDK. */
export interface LoggedError {
  readonly message: string | Error;
  readonly cause: unknown;
}

interface DeviceStorage {
  readonly database: DeviceDatabase;
  readonly databaseId: string;
  readonly blobStore: ReturnType<typeof createMemoryBlobStore>;
  readonly historyKey: Uint8Array;
  readonly transport: DeviceTransport;
  readonly errors: LoggedError[];
  readonly incidents: unknown[];
}

/**
 * One installed client: its own SQLite database and a full `Tearleads`
 * runtime. Apart from `forgeQueuedUpdateSpans` and `relayQueuedUpdate`, which
 * play a modified client, and `queuedDocumentUpdates`, which reads what it
 * would send, nothing here reaches past the SDK's public surface, so a device
 * can only do and see what a real host could.
 */
export class Device {
  private deviceFirstHandle: DeviceFirstContainerContents | null = null;
  private treeStore: ContainerContentsStore | null = null;
  private readonly unsubscribeRuntime: () => void;
  private retired = false;

  private constructor(
    readonly label: string,
    readonly sdk: Tearleads,
    private readonly storage: DeviceStorage,
    private readonly origin: string,
    private readonly keys: DeviceKeys | null,
  ) {
    this.unsubscribeRuntime = sdk.runtime.subscribe(() => {
      if (this.retired) return;
      if (!this.deviceFirstHandle && !this.treeStore) return;
      const runtime = this.sdk.containerContents.workflowRuntime();
      if (this.deviceFirstHandle) {
        this.deviceFirstHandle.view.updateRuntime(runtime);
      } else {
        this.treeStore?.updateRuntime(runtime);
      }
    });
  }

  static async register(origin: string, label: string) {
    const keys: DeviceKeys = {
      encapsulationKeyPair: generateKemSeedAndKeyPair(),
      signingKeyPair: generateSigningSeedAndKeyPair(),
    };
    const device = await Device.open(origin, label, keys);
    await device.sdk.session.bootstrapLocalRootContainer();
    const registered = await device.sdk.session.registerIdentity({
      acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
    });
    if (
      !registered ||
      "status" in registered ||
      !(await device.sdk.session.login(registered.challenge))
    ) {
      throw new Error(`${label} could not register`);
    }
    return { device, keys };
  }

  /** A fresh install of an existing identity: same keys, empty database. */
  static async login(origin: string, label: string, keys: DeviceKeys) {
    const device = await Device.open(origin, label, keys);
    if (!(await device.sdk.session.login())) {
      throw new Error(`${label} could not log in`);
    }
    return device;
  }

  /** A blank unauthenticated install with its own empty local database. */
  static openBlank(origin: string, label: string) {
    return Device.open(origin, label, null);
  }

  private static async open(
    origin: string,
    label: string,
    keys: DeviceKeys | null,
    existing?: DeviceStorage,
    online = true,
  ) {
    const storage: DeviceStorage = existing ?? {
      database: await createTestExecSql(`${label}-${crypto.randomUUID()}`),
      databaseId: `${label}-${crypto.randomUUID()}`,
      blobStore: createMemoryBlobStore(),
      historyKey: crypto.getRandomValues(new Uint8Array(32)),
      transport: new DeviceTransport(origin),
      errors: [],
      incidents: [],
    };
    const sdk = new Tearleads({
      apiBaseUrl: storage.transport.origin,
      identityTrustDomain: origin,
      blobStore: storage.blobStore,
      principalHistoryKeyProvider: async () => storage.historyKey.slice(),
      database: {
        id: storage.databaseId,
        client: {
          async exec({ sql, bind, rowMode }) {
            return {
              rows: await storage.database.execSql(
                sql,
                bind,
                rowMode ? { rowMode } : undefined,
              ),
            };
          },
        },
      },
      logger: {
        log: () => undefined,
        logError: (message, cause) => storage.errors.push({ message, cause }),
      },
      onSecurityIncident: (incident) => {
        storage.incidents.push(incident);
      },
      online,
    });
    if (!online) sdk.network.setMode("offline");
    try {
      if (keys) {
        await sdk.identity.setKeyPairs(keys);
      }
    } catch (error) {
      sdk.dispose();
      if (!existing) {
        storage.transport.dispose();
        storage.database.close();
      }
      throw error;
    }
    return new Device(label, sdk, storage, origin, keys);
  }

  get apiOrigin(): string {
    return this.origin;
  }
  get transport(): DeviceTransport {
    return this.storage.transport;
  }
  get errors(): readonly LoggedError[] {
    return this.storage.errors;
  }
  get incidents(): readonly unknown[] {
    return this.storage.incidents;
  }

  /**
   * Reopens the same SQLite database, blobs, keys, and pins. Callers must first
   * settle in-flight work, or force offline and wait for held syncs to stop.
   * A failed restart closes storage and is fatal to the scenario.
   */
  async restart(online = true): Promise<Device> {
    if (this.retired) throw new Error(`${this.label} is already retired`);
    const organizationId = this.organizationId;
    const twoFactorDeviceToken = this.sdk.session.snapshot.twoFactorDeviceToken;
    const savedKeyPackage =
      this.keys === null && this.sdk.identity.signingFingerprint !== null
        ? await this.sdk.identity.exportKeyPackage()
        : null;
    this.retired = true;
    this.unsubscribeRuntime();
    this.sdk.dispose();
    let next: Device | undefined;
    try {
      next = await Device.open(
        this.origin,
        this.label,
        this.keys,
        this.storage,
        online,
      );
      if (savedKeyPackage) {
        await next.sdk.identity.importKeyPackage(savedKeyPackage);
      }
      if (twoFactorDeviceToken) {
        next.sdk.session.setContext({ twoFactorDeviceToken });
      }
      if (!(await next.sdk.session.login())) {
        throw new Error(`${this.label} could not log in after restart`);
      }
      next.enterOrganization(organizationId);
      return next;
    } catch (error) {
      // Ownership transfers only after login; a failed restart closes storage.
      next?.sdk.dispose();
      this.storage.transport.dispose();
      this.storage.database.close();
      throw error;
    }
  }

  /**
   * Rebuilds the SDK over the same database, keyring history key, and persisted
   * session context without logging in again, as a browser page reload does.
   */
  async reload(online = true): Promise<Device> {
    if (this.retired) throw new Error(`${this.label} is already retired`);
    const snapshot = this.sdk.session.snapshot;
    const savedKeyPackage =
      this.keys === null && this.sdk.identity.signingFingerprint !== null
        ? await this.sdk.identity.exportKeyPackage()
        : null;
    const hadEncryptionKeys =
      (this.sdk.runtime.input().crypto.userEncryptionSecretKeys?.length ?? 0) >
      0;
    const restored: SessionContext = {
      authToken: snapshot.authToken,
      containerId: snapshot.containerId,
      defaultOrganizationId: snapshot.defaultOrganizationId,
      isAuthenticated: snapshot.isAuthenticated,
      isRoot: snapshot.isRoot,
      organizationId: snapshot.organizationId,
      rootAcknowledgments: snapshot.rootAcknowledgments,
      twoFactorDeviceToken: snapshot.twoFactorDeviceToken,
      userId: snapshot.userId,
    };
    this.retired = true;
    this.unsubscribeRuntime();
    this.sdk.dispose();
    let next: Device | undefined;
    try {
      next = await Device.open(
        this.origin,
        this.label,
        this.keys,
        this.storage,
        online,
      );
      if (savedKeyPackage) {
        await next.sdk.identity.importKeyPackage(savedKeyPackage);
      }
      next.sdk.session.setContext(restored);
      if (hadEncryptionKeys && restored.userId) {
        const reloaded = next;
        await until(
          () =>
            (reloaded.sdk.runtime.input().crypto.userEncryptionSecretKeys
              ?.length ?? 0) > 0,
          `${this.label} user encryption keys`,
        );
      }
      return next;
    } catch (error) {
      next?.sdk.dispose();
      this.storage.transport.dispose();
      this.storage.database.close();
      throw error;
    }
  }

  get userId(): string {
    const userId = this.sdk.session.userId;
    if (!userId) throw new Error(`${this.label} has no session`);
    return userId;
  }

  get rootContainerId(): string {
    const containerId = this.sdk.session.containerId;
    if (!containerId) throw new Error(`${this.label} has no root container`);
    return containerId;
  }

  get organizationId(): string {
    const organizationId = this.sdk.session.organizationId;
    if (!organizationId) throw new Error(`${this.label} has no organization`);
    return organizationId;
  }

  /** Works inside `organizationId`, as a member switching to it would. */
  enterOrganization(organizationId: string): void {
    this.sdk.session.setOrganizationId(organizationId);
    const runtime = this.sdk.containerContents.workflowRuntime();
    if (this.deviceFirstHandle) {
      this.deviceFirstHandle.view.updateRuntime(runtime);
    } else {
      this.treeStore?.updateRuntime(runtime);
    }
  }

  async openDeviceFirst(): Promise<DeviceFirstContainerContents> {
    if (!this.deviceFirstHandle) {
      const opened = this.sdk.deviceFirst.open();
      this.deviceFirstHandle = opened;
      this.treeStore = opened.containerStore;
      opened.view.updateRuntime(this.sdk.containerContents.workflowRuntime());
      try {
        await until(
          () => opened.containerStore.getSnapshot().ready,
          `${this.label} device-first tree`,
        );
      } catch (error) {
        this.deviceFirstHandle = null;
        this.treeStore = null;
        throw error;
      }
      opened.view.updateRuntime(this.sdk.containerContents.workflowRuntime());
    }
    return this.deviceFirstHandle;
  }

  async tree(): Promise<ContainerContentsStore> {
    if (!this.treeStore) {
      const store = this.sdk.containerContents.openTree();
      this.treeStore = store;
      store.updateRuntime(this.sdk.containerContents.workflowRuntime());
      try {
        await until(() => store.getSnapshot().ready, `${this.label} tree`);
      } catch (error) {
        this.treeStore = null;
        throw error;
      }
      store.updateRuntime(this.sdk.containerContents.workflowRuntime());
    }
    return this.treeStore;
  }

  /**
   * Waits until this install's tree holds `folderId`, as a user must see a
   * folder before acting on it; a fresh install pulls it from the API.
   */
  async holdFolder(folderId: string): Promise<void> {
    const tree = await this.tree();
    const held = () =>
      tree.getSnapshot().nodes.some((node) => node.id === folderId);
    await until(
      async () => held() || ((await tree.refresh()) && held()),
      `${this.label} folder ${folderId}`,
    );
  }

  /** Simulates the host's network mode and updates its held tree runtime. */
  setOnline(online: boolean): void {
    this.sdk.network.setMode(online ? "online" : "offline");
    const runtime = this.sdk.containerContents.workflowRuntime();
    if (this.deviceFirstHandle) {
      this.deviceFirstHandle.view.updateRuntime(runtime);
    } else {
      this.treeStore?.updateRuntime(runtime);
    }
  }

  /**
   * Plays a dishonest or broken writer: rewrites the declared op spans of
   * this install's queued updates of `appKind` (documents, or folder
   * metadata as `container-metadata`), as a modified client could, so the
   * SDK signs spans its payloads do not carry. The only reach past the SDK's
   * surface, and only into this device's own outgoing queue.
   */
  async forgeQueuedUpdateSpans(
    forge: (span: { start: string; end: string }) => {
      start: string;
      end: string;
    },
    appKind: "container-metadata" | "documents" = "documents",
  ): Promise<number> {
    const rows = (
      await this.storage.database.execSql(
        `SELECT id, partial_start_version_vector AS start,
                partial_end_version_vector AS end
           FROM document_history_updates
          WHERE app_kind = ? AND update_id IS NOT NULL`,
        [appKind],
      )
    ).flatMap(({ end, id, start }) =>
      typeof end === "string" &&
      typeof id === "string" &&
      typeof start === "string"
        ? [{ end, id, start }]
        : [],
    );
    for (const row of rows) {
      const forged = forge({ end: row.end, start: row.start });
      await this.storage.database.execSql(
        `UPDATE document_history_updates
            SET partial_start_version_vector = ?, partial_end_version_vector = ?
          WHERE id = ?`,
        [forged.start, forged.end, row.id],
      );
    }
    return rows.length;
  }

  /**
   * This install's queued updates of `documentId`, oldest first: what its
   * next sync would send. Reads only.
   */
  queuedDocumentUpdates(documentId: string): Promise<QueuedDocumentUpdate[]> {
    return readQueuedDocumentUpdates(this.storage.database.execSql, documentId);
  }

  /**
   * Plays a modified client that relays another writer's operations: queues
   * `update` for `documentId` in this install's own outbox under a fresh
   * update id, so the SDK signs it as this user's on the next sync. Like the
   * other forgeries, it reaches only into this device's own outgoing queue.
   */
  relayQueuedUpdate(
    documentId: string,
    update: QueuedDocumentUpdate,
  ): Promise<void> {
    return queueRelayedDocumentUpdate(
      this.storage.database.execSql,
      documentId,
      update,
    );
  }

  /** Waits until every queued local write has settled with the API. */
  async idle(timeoutMs = 20_000): Promise<void> {
    const coordinator = getOrCreateDomainSyncCoordinator(
      this.sdk.runtime.input().state.domainScope,
    );
    if (!(await coordinator.waitForIdle({ timeoutMs }))) {
      throw new Error(`${this.label} did not settle`);
    }
  }

  /** Sync lanes whose last run failed, with what each reported. */
  failedLanes(): { key: string; lastError: string | null }[] {
    return getOrCreateDomainSyncCoordinator(
      this.sdk.runtime.input().state.domainScope,
    )
      .getSnapshot()
      .lanes.filter((lane) => lane.status === "error")
      .map(({ key, lastError }) => ({ key, lastError }));
  }

  /** An error naming `what` failed, with what this device logged meanwhile. */
  failure(what: string): Error {
    const logged = this.errors.map(({ message, cause }) =>
      cause === undefined
        ? String(message)
        : `${String(message)}: ${String(cause)}`,
    );
    const detail = logged.length ? ` (logged: ${logged.join(" | ")})` : "";
    return new Error(`${this.label}: ${what}${detail}`);
  }

  dispose(): void {
    if (this.retired) return;
    this.retired = true;
    this.unsubscribeRuntime();
    this.sdk.dispose();
    this.storage.transport.dispose();
    this.storage.database.close();
  }
}
