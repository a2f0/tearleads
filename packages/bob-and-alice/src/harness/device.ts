import type {
  ContainerContentsStore,
  DeviceFirstContainerContents,
  EngineClient,
  Session,
  SessionContext,
  Tearleads,
} from "@tearleads/client-sdk";
import type { EngineCompletedDownloadItem } from "@tearleads/core/engine-wasm";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
} from "@tearleads/crypto";
import { addEngineDeviceSignIn } from "./engineDeviceAuthFacade";
import {
  createDeviceStorage,
  type EngineDeviceStorage,
  type EnrolledDeviceCrypto,
  exportDeviceBackupBytes,
  forgeQueuedUpdateSpansInDb,
  readEnrolledDeviceCryptoFromDb,
  readFailedDocumentLanesFromDb,
  readRetiredGroupGrantsFromDb,
  readSecurityIncidentsFromDb,
  readVoidedUpdateErrorsFromDb,
  restoreDeviceBackupBytes,
  syncLiveEngineCredentials,
  waitForEngineIdle,
} from "./engineDeviceHost";
import { openDeviceRuntime } from "./engineDeviceSdk";
import type { LoggedError, WorldOptions } from "./engineDeviceTypes";
import { registerHeldIdentity } from "./registration";
import {
  type QueuedDocumentUpdate,
  queueRelayedDocumentUpdate,
  readQueuedDocumentUpdates,
} from "./relayedUpdate";
import type { DeviceTransport } from "./transport";
import { until } from "./until";

export type { LoggedError };
export type DeviceKeys = Parameters<Tearleads["identity"]["setKeyPairs"]>[0];

/**
 * One installed client backed by the real Rust `EngineClient` on
 * `tearleads-native` (in-memory SQLite and memory blobs by default, or an
 * encrypted SQLite file and blob directory when opted in via `{ persistent: true }`
 * or `keepPersistentDeviceBacking`), and `@tearleads/client-sdk/engine-workflows`.
 * A scenario file that calls `keepWasmEngineHost` runs its devices on the WASM
 * host instead. Apart from `forgeQueuedUpdateSpans`, `relayQueuedUpdate`, and
 * `queuedDocumentUpdates`, nothing reaches past the public engine surface.
 */
export class Device {
  private deviceFirstHandle: DeviceFirstContainerContents | null = null;
  private treeStore: ContainerContentsStore | null = null;
  private readonly unsubscribeRuntime: () => void;
  private retired = false;

  private constructor(
    readonly label: string,
    readonly sdk: Tearleads,
    readonly engine: EngineClient,
    readonly storage: EngineDeviceStorage,
    private readonly origin: string,
    private readonly keys: DeviceKeys | null,
    private readonly options: WorldOptions,
  ) {
    this.unsubscribeRuntime = sdk.runtime.subscribe(() => {
      if (this.retired) return;
      if (!this.deviceFirstHandle && !this.treeStore) return;
      this.syncHeldRuntime();
    });
  }

  private syncHeldRuntime(): void {
    const runtime = this.sdk.containerContents.workflowRuntime();
    if (this.deviceFirstHandle) {
      this.deviceFirstHandle.view.updateRuntime(runtime);
    } else {
      this.treeStore?.updateRuntime(runtime);
    }
  }

  static async register(
    origin: string,
    label: string,
    options: WorldOptions = {},
  ) {
    const keys: DeviceKeys = {
      encapsulationKeyPair: generateKemSeedAndKeyPair(),
      signingKeyPair: generateSigningSeedAndKeyPair(),
    };
    const device = await Device.open(origin, label, keys, options);
    if (!(await registerHeldIdentity(device.sdk))) {
      throw device.failure("could not register");
    }
    return { device, keys };
  }

  /** A fresh install of an existing identity: same keys, empty database. */
  static async login(
    origin: string,
    label: string,
    keys: DeviceKeys,
    options: WorldOptions = {},
  ) {
    const device = await Device.open(origin, label, keys, options);
    if (!(await device.addDeviceSignIn())) {
      throw new Error(`${label} could not log in`);
    }
    return device;
  }

  /** Explicit root-key sign-in that adds this install as a new device. */
  addDeviceSignIn(twoFactor?: Parameters<Session["login"]>[1]) {
    return addEngineDeviceSignIn(this.engine, this.sdk, this.origin, twoFactor);
  }

  /** An install that has not signed in, with its own empty local database. */
  static openBlank(
    origin: string,
    label: string,
    keys?: DeviceKeys,
    options: WorldOptions = {},
  ) {
    return Device.open(origin, label, keys ?? null, options);
  }

  private static async open(
    origin: string,
    label: string,
    keys: DeviceKeys | null,
    opts?: WorldOptions & {
      existing?: EngineDeviceStorage;
      online?: boolean;
    },
  ) {
    const options: WorldOptions = {
      fastKeyRotation: opts?.fastKeyRotation === true,
      fastLaneBackoff: opts?.fastLaneBackoff === true,
      persistent: opts?.persistent === true,
    };
    const { engine, sdk, storage } = await openDeviceRuntime({
      ...opts,
      ...options,
      keys,
      label,
      origin,
    });
    return new Device(label, sdk, engine, storage, origin, keys, options);
  }

  get apiOrigin(): string {
    return this.origin;
  }
  get transport(): DeviceTransport {
    return this.storage.transport;
  }
  get errors(): readonly LoggedError[] {
    return [
      ...this.storage.errors,
      ...readVoidedUpdateErrorsFromDb(this.storage.sql),
    ];
  }
  get incidents(): readonly unknown[] {
    return [
      ...this.storage.incidents,
      ...(this.storage.listSecurityIncidents?.() ??
        readSecurityIncidentsFromDb(this.storage.sql)),
    ];
  }

  /**
   * The signing key and the user's encryption keys, newest first, as a thief of
   * this device's database would read them. The app never sees them.
   */
  heldSecrets(): EnrolledDeviceCrypto {
    return readEnrolledDeviceCryptoFromDb(
      this.storage.sql,
      this.sdk.session.userId,
      this.origin,
    );
  }

  get retiredGroupGrants(): readonly string[] {
    return readRetiredGroupGrantsFromDb(this.storage.sql);
  }

  /** Completed downloads recorded by the Rust engine on this install. */
  async completedDownloads(): Promise<
    ReadonlyArray<EngineCompletedDownloadItem>
  > {
    const res = await this.engine.dispatch({ method: "listDownloadHistory" });
    return res.kind === "downloadHistory" ? res.items : [];
  }

  /** Exports `.tbu` v19 backup bytes via the Rust engine. */
  exportBackup(password?: string): Promise<Uint8Array> {
    return exportDeviceBackupBytes(
      this.engine,
      this.storage.databaseId,
      this.sdk.identity.signingFingerprint,
      password,
      () => this.failure("unexpected backup export response"),
    );
  }

  /** Restores `.tbu` v19 backup bytes onto this install via the Rust engine. */
  restoreBackup(bytes: Uint8Array, password?: string) {
    return restoreDeviceBackupBytes(this.engine, this.origin, bytes, password);
  }

  /**
   * Closes the engine and reopens it over the same SQLite database, blobs,
   * keys, and pins. Callers must first settle in-flight work, or force offline
   * and wait for held syncs to stop. A failed restart destroys storage and is
   * fatal to the scenario.
   */
  async restart(online = true, use = () => this.storage): Promise<Device> {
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
    await this.engine.close().catch(() => undefined);
    const storage = use();
    if (storage !== this.storage) this.storage.destroy();
    let next: Device | undefined;
    try {
      next = await Device.open(this.origin, this.label, this.keys, {
        ...this.options,
        existing: storage,
        online,
      });
      if (savedKeyPackage) {
        await next.sdk.identity.importKeyPackage(savedKeyPackage);
      }
      if (twoFactorDeviceToken) {
        next.sdk.session.setContext({ twoFactorDeviceToken });
      }
      if (!(await next.sdk.session.login())) {
        throw new Error(`${this.label} could not log in after restart`);
      }
      // Kept offline only now, as the app signs nobody in while it is.
      if (!online) next.sdk.network.setMode("offline");
      next.enterOrganization(organizationId);
      await syncLiveEngineCredentials(next.engine, next.sdk, next.origin);
      return next;
    } catch (error) {
      next?.sdk.dispose();
      await next?.engine.close().catch(() => undefined);
      storage.transport.dispose();
      storage.destroy();
      throw error;
    }
  }

  /**
   * Signs in again on an empty database, as after a reset of the app. It keeps the
   * seed behind its writer numbers, as a second open tab does.
   */
  reset(): Promise<Device> {
    const { runtimePeerSeed: seed, transport } = this.storage;
    return this.restart(true, () =>
      createDeviceStorage(
        this.origin,
        this.label,
        () => transport,
        seed,
        this.options.fastLaneBackoff === true,
        this.options.persistent === true,
        this.options.fastKeyRotation === true,
      ),
    );
  }

  /**
   * Rebuilds the engine client over the same database, blobs, and persisted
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
      this.heldSecrets().userEncryptionSecretKeys.length > 0;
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
    await this.engine.close().catch(() => undefined);
    let next: Device | undefined;
    try {
      next = await Device.open(this.origin, this.label, this.keys, {
        ...this.options,
        existing: this.storage,
        online,
      });
      if (savedKeyPackage) {
        await next.sdk.identity.importKeyPackage(savedKeyPackage);
      }
      if (!online) next.sdk.network.setMode("offline");
      next.sdk.session.setContext(restored);
      await syncLiveEngineCredentials(next.engine, next.sdk, next.origin);
      if (hadEncryptionKeys && restored.userId) {
        const reloaded = next;
        await until(
          () => reloaded.heldSecrets().userEncryptionSecretKeys.length > 0,
          `${this.label} user encryption keys`,
        );
      }
      return next;
    } catch (error) {
      next?.sdk.dispose();
      await next?.engine.close().catch(() => undefined);
      this.storage.transport.dispose();
      this.storage.destroy();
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
    this.syncHeldRuntime();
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
    this.syncHeldRuntime();
  }

  /**
   * Plays a dishonest or broken writer: rewrites the declared op spans of
   * this install's queued updates of `appKind` (documents, or folder
   * metadata as `container-metadata`), as a modified client could, so the
   * engine signs spans its payloads do not carry.
   */
  async forgeQueuedUpdateSpans(
    forge: (span: { start: string; end: string }) => {
      start: string;
      end: string;
    },
    appKind: "container-metadata" | "documents" = "documents",
  ): Promise<number> {
    const forgedRows = forgeQueuedUpdateSpansInDb(
      this.storage.sql,
      forge,
      appKind,
    );
    for (const row of forgedRows) {
      this.storage.forgery.forgedByUpdateId.set(row.updateId, row);
    }
    return forgedRows.length;
  }

  /**
   * This install's queued updates of `documentId`, oldest first: what its
   * next sync would send. Reads only.
   */
  queuedDocumentUpdates(documentId: string): Promise<QueuedDocumentUpdate[]> {
    return readQueuedDocumentUpdates(this.storage.sql, documentId);
  }

  /**
   * Plays a modified client that relays another writer's operations: queues
   * `update` for `documentId` in this install's own outbox under a fresh
   * update id, so the engine signs it as this user's on the next sync.
   */
  relayQueuedUpdate(
    documentId: string,
    update: QueuedDocumentUpdate,
  ): Promise<void> {
    return queueRelayedDocumentUpdate(this.storage.sql, documentId, update);
  }

  /** Waits until every queued local write and sync pass has settled. */
  async idle(timeoutMs = 20_000): Promise<void> {
    if (!(await waitForEngineIdle(this.engine, timeoutMs))) {
      throw new Error(`${this.label} did not settle`);
    }
  }

  /** Document sync lanes whose last run recorded a failure message. */
  failedLanes(): { key: string; lastError: string | null }[] {
    return readFailedDocumentLanesFromDb(this.storage.sql);
  }

  /** An error naming `what` failed, with what this device logged meanwhile. */
  failure(what: string): Error {
    const errors = this.storage.persistent ? this.errors : this.storage.errors;
    const logged = errors.map(({ message, cause }) =>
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
    // The engine keeps its files open until its queued work has drained.
    const closing = this.engine.close().catch(() => undefined);
    this.storage.transport.dispose();
    this.storage.close();
    void closing.then(() => this.storage.destroy()).catch(() => undefined);
  }
}
