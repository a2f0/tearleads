import {
  type ClientStorageSessionServiceClient,
  type CoreWasmTransport,
  createClientStorageSessionServiceClient,
  type SqlBatchRequestMessage,
} from "@tearleads/core";
import {
  type CoLocatedSqliteDatabase,
  driveStorageCommandSync,
  type executeSqlBatchSync,
} from "./coLocatedStorageBridge";
import type {
  CoLocatedDomainCommand,
  CoLocatedEngineOpenOptions,
  CoLocatedWorkerRequest,
  CoLocatedWorkerResponse,
  CoLocatedWorkerResultPayload,
} from "./protocol";

/**
 * Storage backend injected into the co-located engine worker (for example
 * `initDatabase` / `closeDatabase` / `deleteDatabase` from
 * `@tearleads/sqlite-worker/load-sqlite3`).
 */
export interface CoLocatedDatabaseBackend {
  open(options: CoLocatedEngineOpenOptions): Promise<CoLocatedSqliteDatabase>;
  close(db: CoLocatedSqliteDatabase | null): Promise<void>;
  delete(db: CoLocatedSqliteDatabase | null): Promise<void>;
}

/** Minimal Dedicated Worker scope interface accepted by the host. */
export interface CoLocatedWorkerScope {
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ): void;
  removeEventListener?(
    type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ): void;
  postMessage(message: CoLocatedWorkerResponse): void;
}

export type CreateCoLocatedEngineWorkerHostOptions = {
  readonly backend: CoLocatedDatabaseBackend;
  readonly executeBatch?: (
    db: CoLocatedSqliteDatabase,
    batch: SqlBatchRequestMessage,
  ) => ReturnType<typeof executeSqlBatchSync>;
} & (
  | { readonly transport: CoreWasmTransport; readonly client?: undefined }
  | {
      readonly client: ClientStorageSessionServiceClient;
      readonly transport?: undefined;
    }
);

export interface CoLocatedEngineWorkerHost {
  dispatch(request: CoLocatedWorkerRequest): Promise<CoLocatedWorkerResponse>;
  attach(scope: CoLocatedWorkerScope): () => void;
  /** Synchronously releases any open Rust storage session (e.g. on worker termination). */
  dispose(): void;
}

interface ActiveWorkerSession {
  readonly db: CoLocatedSqliteDatabase;
  readonly scopeKey: string;
  readonly sessionId: bigint;
}

function describeError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}

function isCoLocatedWorkerRequest(
  value: unknown,
): value is CoLocatedWorkerRequest {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const id = Reflect.get(value, "id");
  const method = Reflect.get(value, "method");
  return (
    typeof id === "number" &&
    (method === "open" ||
      method === "ensureSchema" ||
      method === "upsertCheckpoints" ||
      method === "querySnapshot" ||
      method === "deleteCheckpoint" ||
      method === "close" ||
      method === "delete")
  );
}

class CoLocatedEngineWorkerHostImpl implements CoLocatedEngineWorkerHost {
  private readonly client: ClientStorageSessionServiceClient;
  private active: ActiveWorkerSession | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly options: CreateCoLocatedEngineWorkerHostOptions,
  ) {
    this.client =
      options.client ??
      createClientStorageSessionServiceClient(options.transport);
  }

  dispatch(request: CoLocatedWorkerRequest): Promise<CoLocatedWorkerResponse> {
    let resolveResponse!: (response: CoLocatedWorkerResponse) => void;
    const responsePromise = new Promise<CoLocatedWorkerResponse>((resolve) => {
      resolveResponse = resolve;
    });

    this.queue = this.queue.then(async () => {
      try {
        const payload = await this.handleRequest(request);
        resolveResponse({ id: request.id, ok: true, payload });
      } catch (error: unknown) {
        resolveResponse({
          error: describeError(error),
          id: request.id,
          ok: false,
        });
      }
    });

    return responsePromise;
  }

  attach(scope: CoLocatedWorkerScope): () => void {
    const listener = (event: MessageEvent<unknown>) => {
      if (!isCoLocatedWorkerRequest(event.data)) {
        return;
      }
      void this.dispatch(event.data).then((response) => {
        scope.postMessage(response);
      });
    };
    scope.addEventListener("message", listener);
    return () => {
      scope.removeEventListener?.("message", listener);
    };
  }

  dispose(): void {
    const current = this.active;
    this.active = null;
    if (current) {
      this.closeRustSessionBestEffort(current);
    }
  }

  private closeRustSessionBestEffort(session: ActiveWorkerSession): void {
    try {
      this.client.closeStorageSession({
        scopeKey: session.scopeKey,
        sessionId: session.sessionId,
      });
    } catch {
      // Best-effort session cleanup on close/reopen/delete.
    }
  }

  private async openDatabase(
    openOptions: CoLocatedEngineOpenOptions,
  ): Promise<CoLocatedWorkerResultPayload> {
    if (this.active) {
      const previous = this.active;
      this.active = null;
      this.closeRustSessionBestEffort(previous);
      await this.options.backend.close(previous.db);
    }

    const opened = this.client.openStorageSession({
      scopeKey: openOptions.scopeKey,
    });
    try {
      const db = await this.options.backend.open(openOptions);
      this.active = {
        db,
        scopeKey: openOptions.scopeKey,
        sessionId: opened.sessionId,
      };
      return { kind: "opened", revision: Number(opened.revision) };
    } catch (error) {
      try {
        this.client.closeStorageSession({
          scopeKey: openOptions.scopeKey,
          sessionId: opened.sessionId,
        });
      } catch {
        // Ignore cleanup failure; surface the backend open error.
      }
      throw error;
    }
  }

  private runDomainCommand(
    command: CoLocatedDomainCommand,
  ): CoLocatedWorkerResultPayload {
    const session = this.active;
    if (!session) {
      throw new Error("Co-located engine worker database is not open.");
    }
    const result = driveStorageCommandSync({
      client: this.client,
      command,
      db: session.db,
      ...(this.options.executeBatch
        ? { executeBatch: this.options.executeBatch }
        : {}),
      scopeKey: session.scopeKey,
      sessionId: session.sessionId,
    });
    return { kind: "command", result };
  }

  private async teardown(
    mode: "close" | "delete",
  ): Promise<CoLocatedWorkerResultPayload> {
    const current = this.active;
    this.active = null;
    if (current) {
      this.closeRustSessionBestEffort(current);
    }
    if (mode === "delete") {
      await this.options.backend.delete(current?.db ?? null);
      return { kind: "deleted" };
    }
    await this.options.backend.close(current?.db ?? null);
    return { kind: "closed" };
  }

  private handleRequest(
    request: CoLocatedWorkerRequest,
  ): Promise<CoLocatedWorkerResultPayload> {
    switch (request.method) {
      case "open":
        return this.openDatabase(request.options);
      case "ensureSchema":
        return Promise.resolve(
          this.runDomainCommand({ method: "ensureSchema" }),
        );
      case "upsertCheckpoints":
        return Promise.resolve(
          this.runDomainCommand({
            entries: request.entries,
            method: "upsertCheckpoints",
          }),
        );
      case "querySnapshot":
        return Promise.resolve(
          this.runDomainCommand({
            ...(request.keyPrefix !== undefined
              ? { keyPrefix: request.keyPrefix }
              : {}),
            method: "querySnapshot",
          }),
        );
      case "deleteCheckpoint":
        return Promise.resolve(
          this.runDomainCommand({
            key: request.key,
            method: "deleteCheckpoint",
          }),
        );
      case "close":
        return this.teardown("close");
      case "delete":
        return this.teardown("delete");
    }
  }
}

/**
 * Creates the in-worker host that co-locates `@tearleads/core` WASM and
 * `sqlite3.wasm` (`opfs-sahpool` + ChaCha20) in one Dedicated Worker.
 *
 * Only `open`, `close`, and `delete` perform async OPFS VFS lifecycle work.
 * Every domain command runs completely synchronously against SQLite inside the
 * worker via {@link driveStorageCommandSync}, eliminating per-statement
 * `postMessage` hops and `TransactionLease` coordination.
 */
export function createCoLocatedEngineWorkerHost(
  options: CreateCoLocatedEngineWorkerHostOptions,
): CoLocatedEngineWorkerHost {
  return new CoLocatedEngineWorkerHostImpl(options);
}
