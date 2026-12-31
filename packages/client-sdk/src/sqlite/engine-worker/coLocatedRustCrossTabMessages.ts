import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import type { CoLocatedRustEngineCommand } from "./coLocatedRustWorkerClient";
import type { CoLocatedRustEngineResultPayload } from "./protocol/coLocatedRustEngineProtocol";
import {
  hasValidMethodPayload,
  isPlainRecord,
  prop,
} from "./protocol/coLocatedRustEngineValidators";
import { isNonEmptyString } from "./protocol/coLocatedRustWorkerValidators";

/** The leader as tabs of another engine see it. */
export interface OtherEngineLeader {
  readonly epoch: number;
  readonly scopeKey: string;
}

export interface CoLocatedRustLeaderAnnouncement extends OtherEngineLeader {
  readonly leaderId: string;
}

/**
 * Tells tabs of other engines who leads. Releases before this type announce
 * themselves with `leader-ready`, and do not understand this message, so they
 * never take its sender for their own leader.
 */
export interface EngineLeaderMessage extends OtherEngineLeader {
  readonly type: "engine-leader";
  readonly engineId: string;
}

export type CoLocatedRustCrossTabMessage =
  | { readonly type: "leader-ping"; readonly senderId: string }
  | ({ readonly type: "leader-ready" } & CoLocatedRustLeaderAnnouncement)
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
      /** The leader lost its engine before it could answer. */
      readonly isEngineLost?: boolean;
    }
  | {
      readonly type: "invalidate-slices";
      readonly leaderId: string;
      readonly epoch: number;
      readonly sliceKeys: ReadonlyArray<string>;
    }
  | {
      readonly type: "payment-required";
      readonly leaderId: string;
      readonly epoch: number;
      readonly organizationId: string;
    }
  | {
      readonly type: "sync-status";
      readonly leaderId: string;
      readonly epoch: number;
      readonly status: EngineWasmSyncStatus;
    };

type WithoutLeader<T> = T extends unknown
  ? Omit<T, "epoch" | "leaderId">
  : never;

/** What the leader passes on to its followers, before it adds who it is. */
export type CoLocatedRustLeaderNews = WithoutLeader<
  Extract<
    CoLocatedRustCrossTabMessage,
    { readonly type: "invalidate-slices" | "payment-required" | "sync-status" }
  >
>;

export interface CoLocatedRustBroadcastChannel {
  postMessage(
    message: CoLocatedRustCrossTabMessage | EngineLeaderMessage,
  ): void;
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

function isReplyMessage(data: Record<string, unknown>): boolean {
  if (
    typeof prop(data, "requestId") !== "string" ||
    typeof prop(data, "targetId") !== "string"
  ) {
    return false;
  }
  if (prop(data, "ok") === true) return isPlainRecord(prop(data, "payload"));
  const isEngineLost = prop(data, "isEngineLost");
  return (
    prop(data, "ok") === false &&
    typeof prop(data, "error") === "string" &&
    (isEngineLost === undefined || typeof isEngineLost === "boolean")
  );
}

export function isRustCrossTabMessage(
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
      return isReplyMessage(data);
    case "invalidate-slices":
      return (
        typeof prop(data, "leaderId") === "string" &&
        typeof prop(data, "epoch") === "number" &&
        isStringArray(prop(data, "sliceKeys"))
      );
    case "payment-required":
      return (
        typeof prop(data, "leaderId") === "string" &&
        typeof prop(data, "epoch") === "number" &&
        isNonEmptyString(prop(data, "organizationId"))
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
