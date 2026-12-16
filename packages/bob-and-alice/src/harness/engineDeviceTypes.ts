import type { Database } from "bun:sqlite";
import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import type { DeviceTransport } from "./transport";

/** One `logError` report from the SDK or Rust engine. */
export interface LoggedError {
  readonly message: string | Error;
  readonly cause: unknown;
}

export interface ForgedSpanEntry {
  readonly appKind: "container-metadata" | "documents";
  readonly end: string;
  readonly localId: string;
  readonly start: string;
  readonly updateData: string;
  readonly updateId: string;
}

export interface CachedContainerKek {
  readonly containerId: string;
  readonly containerKeyEpochId: string;
  readonly wraps: ReadonlyArray<Record<string, unknown>>;
}

export interface CachedContentKeyBundle {
  readonly contentKeyEpoch: number;
  readonly documentId: string;
  readonly targets: ReadonlyArray<Record<string, unknown>>;
}

export interface ForgeryInterceptorState {
  readonly containerKeksByEpochId: Map<string, CachedContainerKek>;
  readonly contentKeyBundlesByDocId: Map<string, CachedContentKeyBundle>;
  readonly forgedByUpdateId: Map<string, ForgedSpanEntry>;
  readonly groupMemberEnvelopes: Array<Record<string, unknown>>;
}

export interface EngineDeviceStorage {
  readonly blobs: Map<string, Uint8Array>;
  readonly blobKey: Uint8Array;
  readonly databaseId: string;
  readonly db: Database;
  readonly errors: LoggedError[];
  readonly forgery: ForgeryInterceptorState;
  readonly incidents: unknown[];
  readonly runtimePeerSeed: string;
  readonly transport: DeviceTransport;
}

export interface EngineAuthFacadeDeps {
  readonly engine: EngineClient;
  readonly origin: string;
  readonly shell: Tearleads;
  readonly storage: EngineDeviceStorage;
}
