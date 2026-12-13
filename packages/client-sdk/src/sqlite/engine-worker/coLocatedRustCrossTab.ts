import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import type { CoLocatedRustEngineResultPayload } from "./coLocatedRustEngineProtocol";
import {
  hasValidMethodPayload,
  isPlainRecord,
  prop,
} from "./coLocatedRustEngineValidators";
import type { CoLocatedRustEngineCommand } from "./coLocatedRustWorkerClient";
import type { CoLocatedEngineOpenOptions } from "./protocol";

export type CoLocatedRustCrossTabMessage =
  | { readonly type: "leader-ping"; readonly senderId: string }
  | {
      readonly type: "leader-ready";
      readonly leaderId: string;
      readonly epoch: number;
      readonly scopeKey: string;
    }
  | {
      readonly type: "leader-closing";
      readonly leaderId: string;
      readonly epoch: number;
    }
  | {
      readonly type: "database-deleted";
      readonly leaderId: string;
      readonly epoch: number;
    }
  | {
      readonly type: "delete-database";
      readonly requestId: string;
      readonly senderId: string;
      readonly scopeKey: string;
      readonly epoch: number;
    }
  | {
      readonly type: "command";
      readonly requestId: string;
      readonly senderId: string;
      readonly command: CoLocatedRustEngineCommand;
    }
  | {
      readonly type: "reply";
      readonly requestId: string;
      readonly targetId: string;
      readonly ok: true;
      readonly payload: CoLocatedRustEngineResultPayload;
    }
  | {
      readonly type: "reply";
      readonly requestId: string;
      readonly targetId: string;
      readonly ok: false;
      readonly error: string;
    }
  | {
      readonly type: "invalidate-slices";
      readonly leaderId: string;
      readonly epoch: number;
      readonly sliceKeys: ReadonlyArray<string>;
    }
  | {
      readonly type: "sync-status";
      readonly leaderId: string;
      readonly epoch: number;
      readonly status: EngineWasmSyncStatus;
    };

export interface CoLocatedRustBroadcastChannel {
  postMessage(message: CoLocatedRustCrossTabMessage): void;
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ): void;
  removeEventListener(
    type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ): void;
  close(): void;
}

export function defaultRustChannelName(
  openOptions: CoLocatedEngineOpenOptions,
): string {
  return `tearleads-rust-engine:${encodeURIComponent(openOptions.dbName)}`;
}

export function defaultRustLockName(
  openOptions: Pick<CoLocatedEngineOpenOptions, "dbName">,
): string {
  // Key the exclusive leader lock by dbName to match SAHPool's per-dbName OPFS
  // directory so two tabs can never contend on the same SQLite handles.
  return `tearleads-rust-engine-lock:${encodeURIComponent(openOptions.dbName)}`;
}

export function validateRustCoordinatorOpenOptions(
  openOptions: CoLocatedEngineOpenOptions,
): void {
  if (
    openOptions.dbName.length === 0 ||
    openOptions.scopeKey.length === 0 ||
    openOptions.key.length === 0
  ) {
    throw new Error(
      "Co-located Rust engine coordinator requires non-empty dbName, scopeKey, and key.",
    );
  }
  if (
    openOptions.persistence === "opfs-sahpool" &&
    !openOptions.runtimePeerSeed
  ) {
    throw new Error(
      'Persistent Rust engine coordinator requires openOptions.runtimePeerSeed when persistence is "opfs-sahpool".',
    );
  }
  if (
    openOptions.blobKey !== undefined &&
    (!(openOptions.blobKey instanceof Uint8Array) ||
      openOptions.blobKey.byteLength !== 32)
  ) {
    throw new Error(
      "Co-located Rust engine coordinator blobKey must be a 32-byte Uint8Array.",
    );
  }
}

export function describeRustCoordinatorError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}

export function resolveDefaultRustChannel(
  name: string,
): CoLocatedRustBroadcastChannel {
  if (typeof BroadcastChannel !== "function") {
    throw new Error(
      "BroadcastChannel is unavailable; pass createBroadcastChannel in options.",
    );
  }
  return new BroadcastChannel(name);
}

function isStringArray(value: unknown): value is ReadonlyArray<string> {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
  );
}

function isDeleteDatabaseMessage(data: Record<string, unknown>): boolean {
  return (
    typeof prop(data, "requestId") === "string" &&
    typeof prop(data, "senderId") === "string" &&
    typeof prop(data, "scopeKey") === "string" &&
    typeof prop(data, "epoch") === "number"
  );
}

function isRustCrossTabMessage(
  data: unknown,
): data is CoLocatedRustCrossTabMessage {
  if (!isPlainRecord(data)) {
    return false;
  }
  const type = prop(data, "type");
  switch (type) {
    case "leader-ping":
      return typeof prop(data, "senderId") === "string";
    case "leader-ready":
      return (
        typeof prop(data, "leaderId") === "string" &&
        typeof prop(data, "epoch") === "number" &&
        typeof prop(data, "scopeKey") === "string"
      );
    case "leader-closing":
    case "database-deleted":
      return (
        typeof prop(data, "leaderId") === "string" &&
        typeof prop(data, "epoch") === "number"
      );
    case "delete-database":
      return isDeleteDatabaseMessage(data);
    case "command": {
      const command = prop(data, "command");
      if (
        typeof prop(data, "requestId") !== "string" ||
        typeof prop(data, "senderId") !== "string" ||
        !isPlainRecord(command)
      ) {
        return false;
      }
      const method = prop(command, "method");
      return (
        typeof method === "string" &&
        method !== "open" &&
        method !== "close" &&
        method !== "delete" &&
        hasValidMethodPayload(command, method)
      );
    }
    case "reply":
      if (
        typeof prop(data, "requestId") !== "string" ||
        typeof prop(data, "targetId") !== "string" ||
        typeof prop(data, "ok") !== "boolean"
      ) {
        return false;
      }
      return prop(data, "ok") === true
        ? isPlainRecord(prop(data, "payload"))
        : typeof prop(data, "error") === "string";
    case "invalidate-slices":
      return (
        typeof prop(data, "leaderId") === "string" &&
        typeof prop(data, "epoch") === "number" &&
        isStringArray(prop(data, "sliceKeys"))
      );
    case "sync-status":
      return (
        typeof prop(data, "leaderId") === "string" &&
        typeof prop(data, "epoch") === "number" &&
        isPlainRecord(prop(data, "status"))
      );
    default:
      return false;
  }
}

export interface CoLocatedRustCrossTabHandlers {
  readonly onLeaderPing: () => void;
  readonly onLeaderReady: (
    leaderId: string,
    epoch: number,
    scopeKey: string,
  ) => void;
  readonly onLeaderClosing: (leaderId: string, epoch: number) => void;
  readonly onDatabaseDeleted: (leaderId: string, epoch: number) => void;
  readonly onDeleteDatabaseRequest: (
    requestId: string,
    senderId: string,
    scopeKey: string,
    epoch: number,
  ) => void;
  readonly onForwardedCommand: (
    requestId: string,
    senderId: string,
    command: CoLocatedRustEngineCommand,
  ) => void;
  readonly onInvalidateSlices: (
    leaderId: string,
    epoch: number,
    sliceKeys: ReadonlyArray<string>,
  ) => void;
  readonly onSyncStatus: (
    leaderId: string,
    epoch: number,
    status: EngineWasmSyncStatus,
  ) => void;
}

interface PendingForwardedCommand {
  readonly resolve: (payload: CoLocatedRustEngineResultPayload) => void;
  readonly reject: (error: Error) => void;
  readonly timeoutId: ReturnType<typeof setTimeout>;
}

export class CoLocatedRustCrossTabChannel {
  private channel: CoLocatedRustBroadcastChannel | null = null;
  private listener: ((event: MessageEvent<unknown>) => void) | null = null;
  private nextForwardId = 1;
  private readonly forwarded = new Map<string, PendingForwardedCommand>();

  constructor(
    private readonly tabId: string,
    private readonly channelName: string,
    private readonly commandTimeoutMs: number,
    private readonly createChannel: (
      name: string,
    ) => CoLocatedRustBroadcastChannel,
    private readonly handlers: CoLocatedRustCrossTabHandlers,
  ) {}

  ensureOpen(): void {
    if (this.channel) {
      return;
    }
    const channel = this.createChannel(this.channelName);
    const listener = (event: MessageEvent<unknown>) => {
      if (!isRustCrossTabMessage(event.data)) {
        return;
      }
      this.handleMessage(event.data);
    };
    channel.addEventListener("message", listener);
    this.channel = channel;
    this.listener = listener;
  }

  post(message: CoLocatedRustCrossTabMessage): void {
    try {
      this.channel?.postMessage(message);
    } catch {
      // Ignore post errors if the channel closed during teardown.
    }
  }

  forward(
    command: CoLocatedRustEngineCommand,
  ): Promise<CoLocatedRustEngineResultPayload> {
    this.ensureOpen();
    const requestId = `${this.tabId}:${this.nextForwardId}`;
    this.nextForwardId += 1;
    return new Promise<CoLocatedRustEngineResultPayload>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.forwarded.delete(requestId);
        reject(
          new Error(
            `Forwarded Rust engine command "${command.method}" timed out after ${this.commandTimeoutMs}ms.`,
          ),
        );
      }, this.commandTimeoutMs);
      this.forwarded.set(requestId, { reject, resolve, timeoutId });
      this.post({
        command,
        requestId,
        senderId: this.tabId,
        type: "command",
      });
    });
  }

  forwardDeleteDatabase(
    scopeKey: string,
    epoch: number,
  ): Promise<CoLocatedRustEngineResultPayload> {
    this.ensureOpen();
    const requestId = `${this.tabId}:${this.nextForwardId}`;
    this.nextForwardId += 1;
    return new Promise<CoLocatedRustEngineResultPayload>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.forwarded.delete(requestId);
        reject(
          new Error(
            `Forwarded Rust engine deleteDatabase timed out after ${this.commandTimeoutMs}ms.`,
          ),
        );
      }, this.commandTimeoutMs);
      this.forwarded.set(requestId, { reject, resolve, timeoutId });
      this.post({
        epoch,
        requestId,
        scopeKey,
        senderId: this.tabId,
        type: "delete-database",
      });
    });
  }

  postReply(
    requestId: string,
    targetId: string,
    result:
      | {
          readonly ok: true;
          readonly payload: CoLocatedRustEngineResultPayload;
        }
      | { readonly ok: false; readonly error: string },
  ): void {
    if (result.ok) {
      this.post({
        ok: true,
        payload: result.payload,
        requestId,
        targetId,
        type: "reply",
      });
    } else {
      this.post({
        error: result.error,
        ok: false,
        requestId,
        targetId,
        type: "reply",
      });
    }
  }

  reply(
    requestId: string,
    targetId: string,
    execution: Promise<CoLocatedRustEngineResultPayload>,
  ): void {
    void execution.then(
      (payload) => this.postReply(requestId, targetId, { ok: true, payload }),
      (error: unknown) =>
        this.postReply(requestId, targetId, {
          error: describeRustCoordinatorError(error),
          ok: false,
        }),
    );
  }

  failAll(reason: string): void {
    for (const pending of this.forwarded.values()) {
      clearTimeout(pending.timeoutId);
      pending.reject(new Error(reason));
    }
    this.forwarded.clear();
  }

  close(): void {
    this.failAll("Co-located Rust engine cross-tab channel closed.");
    if (this.channel && this.listener) {
      this.channel.removeEventListener("message", this.listener);
    }
    try {
      this.channel?.close();
    } catch {
      // Best-effort close.
    }
    this.channel = null;
    this.listener = null;
  }

  private handleMessage(message: CoLocatedRustCrossTabMessage): void {
    switch (message.type) {
      case "leader-ping":
        this.handlers.onLeaderPing();
        return;
      case "leader-ready":
        this.handlers.onLeaderReady(
          message.leaderId,
          message.epoch,
          message.scopeKey,
        );
        return;
      case "leader-closing":
        this.handlers.onLeaderClosing(message.leaderId, message.epoch);
        return;
      case "database-deleted":
        this.handlers.onDatabaseDeleted(message.leaderId, message.epoch);
        return;
      case "delete-database":
        this.handlers.onDeleteDatabaseRequest(
          message.requestId,
          message.senderId,
          message.scopeKey,
          message.epoch,
        );
        return;
      case "command":
        this.handlers.onForwardedCommand(
          message.requestId,
          message.senderId,
          message.command,
        );
        return;
      case "invalidate-slices":
        this.handlers.onInvalidateSlices(
          message.leaderId,
          message.epoch,
          message.sliceKeys,
        );
        return;
      case "sync-status":
        this.handlers.onSyncStatus(
          message.leaderId,
          message.epoch,
          message.status,
        );
        return;
      case "reply": {
        if (message.targetId !== this.tabId) {
          return;
        }
        const pending = this.forwarded.get(message.requestId);
        if (!pending) {
          return;
        }
        clearTimeout(pending.timeoutId);
        this.forwarded.delete(message.requestId);
        if (message.ok) {
          pending.resolve(message.payload);
        } else {
          pending.reject(new Error(message.error));
        }
      }
    }
  }
}
