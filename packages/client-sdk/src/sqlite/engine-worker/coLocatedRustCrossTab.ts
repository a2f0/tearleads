import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import {
  type CoLocatedRustBroadcastChannel,
  type CoLocatedRustCrossTabMessage,
  type CoLocatedRustLeaderAnnouncement,
  isRustCrossTabMessage,
  type OtherEngineLeader,
} from "./coLocatedRustCrossTabMessages";
import type { CoLocatedRustEngineCommand } from "./coLocatedRustWorkerClient";
import { EngineLobby } from "./engineLobby";
import { EngineLostError, isEngineLostError } from "./engineLostError";
import type { CoLocatedEngineOpenOptions } from "./protocol";
import type { CoLocatedRustEngineResultPayload } from "./protocol/coLocatedRustEngineProtocol";
import {
  bulkRustCommandTimeoutMs,
  isBulkRustCommand,
} from "./rustCommandTimeout";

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

export interface CoLocatedRustCrossTabHandlers {
  readonly onLeaderPing: () => void;
  readonly onLeaderReady: (leader: CoLocatedRustLeaderAnnouncement) => void;
  readonly onOtherEngineLeader: (leader: OtherEngineLeader) => void;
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
  readonly onPaymentRequired: (epoch: number, organizationId: string) => void;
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

/** Wires a coordinator's cross-tab handlers, gating leader news on `ignoresLeader`. */
export function buildCoordinatorCrossTabHandlers(input: {
  readonly executeOnLeader: (
    command: CoLocatedRustEngineCommand,
    onTrapped?: (error: string) => void,
  ) => Promise<CoLocatedRustEngineResultPayload>;
  readonly getReply: () => (
    requestId: string,
    senderId: string,
    run: (
      onTrapped: (error: string) => void,
    ) => Promise<CoLocatedRustEngineResultPayload>,
  ) => void;
  readonly handleDatabaseDeleted: (epoch: number) => void;
  readonly handleDeleteDatabaseRequest: (
    requestId: string,
    senderId: string,
    scopeKey: string,
    epoch: number,
  ) => void;
  readonly ignoresLeader: (epoch: number) => boolean;
  readonly isLeader: () => boolean;
  readonly onInvalidateSlices: (sliceKeys: ReadonlyArray<string>) => void;
  readonly onLeaderClosing: (leaderId: string, epoch: number) => void;
  readonly onLeaderPing: () => void;
  readonly onLeaderReady: (leader: CoLocatedRustLeaderAnnouncement) => void;
  readonly onOtherEngineLeader: (leader: OtherEngineLeader) => void;
  readonly onPaymentRequired: (organizationId: string) => void;
  readonly onSyncStatus: (status: EngineWasmSyncStatus) => void;
}): CoLocatedRustCrossTabHandlers {
  return {
    onDatabaseDeleted: (_id, epoch) => {
      if (!input.ignoresLeader(epoch)) input.handleDatabaseDeleted(epoch);
    },
    onDeleteDatabaseRequest: (requestId, senderId, scopeKey, epoch) =>
      input.handleDeleteDatabaseRequest(requestId, senderId, scopeKey, epoch),
    onForwardedCommand: (requestId, senderId, command) => {
      if (input.isLeader()) {
        input.getReply()(requestId, senderId, (onTrapped) =>
          input.executeOnLeader(command, onTrapped),
        );
      }
    },
    onInvalidateSlices: (_id, epoch, sliceKeys) => {
      if (!input.ignoresLeader(epoch)) input.onInvalidateSlices(sliceKeys);
    },
    onLeaderClosing: (leaderId, epoch) =>
      input.onLeaderClosing(leaderId, epoch),
    onLeaderPing: () => input.onLeaderPing(),
    onLeaderReady: (leader) => input.onLeaderReady(leader),
    onOtherEngineLeader: (leader) => input.onOtherEngineLeader(leader),
    onPaymentRequired: (epoch, orgId) => {
      if (!input.ignoresLeader(epoch)) input.onPaymentRequired(orgId);
    },
    onSyncStatus: (_id, epoch, status) => {
      if (!input.ignoresLeader(epoch)) input.onSyncStatus(status);
    },
  };
}

export class CoLocatedRustCrossTabChannel {
  private channel: CoLocatedRustBroadcastChannel | null = null;
  private listener: ((event: MessageEvent<unknown>) => void) | null = null;
  private nextForwardId = 1;
  private readonly forwarded = new Map<string, PendingForwardedCommand>();
  private readonly channelName: string;
  private readonly lobby: EngineLobby | null;

  /** With an `engineId`, `name` is the lobby and the engine gets its own channel. */
  constructor(
    private readonly tabId: string,
    name: string,
    engineId: string | undefined,
    private readonly commandTimeoutMs: number,
    private readonly createChannel: (
      name: string,
    ) => CoLocatedRustBroadcastChannel,
    private readonly handlers: CoLocatedRustCrossTabHandlers,
  ) {
    this.channelName =
      engineId === undefined ? name : `${name}:${encodeURIComponent(engineId)}`;
    this.lobby =
      engineId === undefined
        ? null
        : new EngineLobby({
            createChannel,
            engineId,
            name,
            onLeaderPing: handlers.onLeaderPing,
            onOtherLeader: handlers.onOtherEngineLeader,
          });
  }

  ensureOpen(): void {
    if (this.channel) {
      return;
    }
    this.lobby?.open();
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
      // Every leader listens in the lobby, so one question there is enough.
      if (this.lobby && message.type === "leader-ping") {
        this.lobby.askForLeader(message.senderId);
        return;
      }
      if (message.type === "leader-ready") this.lobby?.announceLeader(message);
      this.channel?.postMessage(message);
    } catch {
      // Ignore post errors if the channel closed during teardown.
    }
  }

  forward(
    command: CoLocatedRustEngineCommand,
  ): Promise<CoLocatedRustEngineResultPayload> {
    return this.askLeader(
      `command "${command.method}"`,
      (requestId) => ({
        command,
        requestId,
        senderId: this.tabId,
        type: "command",
      }),
      isBulkRustCommand(command)
        ? bulkRustCommandTimeoutMs(this.commandTimeoutMs)
        : this.commandTimeoutMs,
    );
  }

  forwardDeleteDatabase(
    scopeKey: string,
    epoch: number,
  ): Promise<CoLocatedRustEngineResultPayload> {
    return this.askLeader("deleteDatabase", (requestId) => ({
      epoch,
      requestId,
      scopeKey,
      senderId: this.tabId,
      type: "delete-database",
    }));
  }

  /** Posts a request to the leading tab and waits for its answer. */
  private askLeader(
    what: string,
    message: (requestId: string) => CoLocatedRustCrossTabMessage,
    timeoutMs = this.commandTimeoutMs,
  ): Promise<CoLocatedRustEngineResultPayload> {
    this.ensureOpen();
    const requestId = `${this.tabId}:${this.nextForwardId}`;
    this.nextForwardId += 1;
    return new Promise<CoLocatedRustEngineResultPayload>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.forwarded.delete(requestId);
        reject(
          new EngineLostError(
            `Forwarded Rust engine ${what} timed out after ${timeoutMs}ms.`,
          ),
        );
      }, timeoutMs);
      this.forwarded.set(requestId, { reject, resolve, timeoutId });
      this.post(message(requestId));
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
      | {
          readonly ok: false;
          readonly error: string;
          readonly isEngineLost?: boolean;
        },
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
        ...(result.isEngineLost ? { isEngineLost: true } : {}),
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
    run: (
      onTrapped: (error: string) => void,
    ) => Promise<CoLocatedRustEngineResultPayload>,
  ): void {
    let replied = false;
    const execution = run((error) => {
      if (replied) return;
      replied = true;
      this.postReply(requestId, targetId, {
        error,
        isEngineLost: false,
        ok: false,
      });
    });
    void execution.then(
      (payload) => {
        if (replied) return;
        replied = true;
        this.postReply(requestId, targetId, { ok: true, payload });
      },
      (error: unknown) => {
        if (replied) return;
        replied = true;
        this.postReply(requestId, targetId, {
          error: describeRustCoordinatorError(error),
          isEngineLost: isEngineLostError(error),
          ok: false,
        });
      },
    );
  }

  failAll(reason: string): void {
    for (const pending of this.forwarded.values()) {
      clearTimeout(pending.timeoutId);
      pending.reject(new EngineLostError(reason));
    }
    this.forwarded.clear();
  }

  close(): void {
    this.failAll("Co-located Rust engine cross-tab channel closed.");
    if (this.channel && this.listener) {
      this.channel.removeEventListener("message", this.listener);
    }
    try {
      this.lobby?.close();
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
        this.handlers.onLeaderReady(message);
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
      case "payment-required":
        this.handlers.onPaymentRequired(message.epoch, message.organizationId);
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
          pending.reject(
            message.isEngineLost === true
              ? new EngineLostError(message.error)
              : new Error(message.error),
          );
        }
      }
    }
  }
}
