import type {
  ApiNetworkFailureDetails,
  ApiRequestMetrics,
} from "@tearleads/api-client";
import type { UserDeviceDescriptor } from "@tearleads/crypto";
import type { Blobs, Thumbnails } from "./client/blobs";
import type { ContainerContents } from "./client/containerContents";
import type { DeviceFirst } from "./client/deviceFirst";
import type { Documents } from "./client/documents";
import type { Identity } from "./client/identity";
import type { UserIdentities } from "./client/identity/userIdentities";
import type { Organizations } from "./client/organizations";
import type { Root } from "./client/root";
import type { ApiVersion } from "./client/runtime/apiVersion";
import type { Database } from "./client/runtime/database";
import type { Events } from "./client/runtime/events";
import type { Network } from "./client/runtime/network";
import type { SyncBillingGate } from "./client/runtime/syncBillingGate";
import type { SecurityIncidents } from "./client/securityIncidents";
import type { UserDevices } from "./client/session/installDevice";
import type { Session } from "./client/session/sessionTypes";
import type { TwoFactor } from "./client/twoFactor";
import type { DomainScope } from "./data/shared/domainScope";
import type { Runtime } from "./workflows/shared/shellRuntimeTypes";

/** Public host surface implemented by `createEngineRuntimeShell` and engine harnesses. */
export interface Tearleads {
  readonly apiRequests: ApiRequestMetrics;
  readonly apiVersion: ApiVersion;
  readonly blobs: Blobs;
  readonly containerContents: ContainerContents;
  readonly database: Database;
  readonly deviceFirst: DeviceFirst;
  readonly devices: UserDevices;
  readonly domainScope: DomainScope;
  readonly documents: Documents;
  readonly events: Events;
  readonly identity: Identity;
  readonly network: Network;
  readonly organizations: Organizations;
  readonly root: Root;
  readonly runtime: Runtime;
  readonly securityIncidents: SecurityIncidents;
  readonly session: Session;
  readonly subscribeApiNetworkFailures: (
    listener: (details: ApiNetworkFailureDetails) => void,
  ) => () => void;
  readonly syncBillingGate: SyncBillingGate;
  readonly thumbnails: Thumbnails;
  readonly twoFactor: TwoFactor;
  readonly userIdentities: UserIdentities;
  /** What the host says this install is; null if it cannot. Never rejects. */
  detectDeviceDescriptor?(): Promise<UserDeviceDescriptor | null>;
  dispose(): void;
  log(message: string): void;
  logError(message: string | Error, cause?: unknown): void;
  openServerEventsSocket(wsUrl: string, ticket: string): WebSocket;
  requestWebSocketTicket(): Promise<string | null>;
}
