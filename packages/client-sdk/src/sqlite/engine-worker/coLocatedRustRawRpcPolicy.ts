/**
 * What the engine worker does with a forwarded `RpcRequest`, decided from the
 * method it names. The worker owns the engine's lifecycle and its sync
 * runtime, so the calls that drive those are not accepted as frames: they
 * reach the engine only through the worker's own `open`, `close`, `delete`,
 * and sync control messages, which keep its effect runner in step.
 */
export type CoLocatedRustRawRpcRule =
  | { readonly kind: "forward" }
  /**
   * Forward, then run the effects of the status in this response field.
   * `maySignOut` marks the one call a frame may flag as signing out.
   */
  | {
      readonly kind: "applyStatus";
      readonly statusField: number;
      readonly maySignOut?: true;
    }
  /** Answer from an engine without a database, whether or not one is open. */
  | { readonly kind: "withoutDatabase" }
  /** Forward only when the worker was started with local seeding allowed. */
  | { readonly kind: "localSeed" }
  | { readonly kind: "refuse" };

const ENGINE = "tearleads.engine.v1.";
const SYNC_SERVICE = `${ENGINE}EngineSyncService/`;
const SYSTEM_SERVICE = `${ENGINE}EngineSystemService/`;
const IDENTITY_SERVICE = `${ENGINE}EngineIdentityService/`;
const REMOTE_SERVICE = `${ENGINE}EngineRemoteWorkflowService/`;
const CONTAINER_SERVICE = `${ENGINE}EngineContainerService/`;
const DOCUMENT_SERVICE = `${ENGINE}EngineDocumentService/`;
const BILLING_SERVICE = "tearleads.engine.billing.v1.EngineBillingService/";

const FORWARD: CoLocatedRustRawRpcRule = { kind: "forward" };
const REFUSE: CoLocatedRustRawRpcRule = { kind: "refuse" };
const WITHOUT_DATABASE: CoLocatedRustRawRpcRule = { kind: "withoutDatabase" };
const LOCAL_SEED: CoLocatedRustRawRpcRule = { kind: "localSeed" };
/** `SyncStatus status = 1` on the response message. */
const STATUS: CoLocatedRustRawRpcRule = { kind: "applyStatus", statusField: 1 };
/** `SyncStatus remote_sync_status = 2`, set when the engine went remote. */
const REMOTE_STATUS: CoLocatedRustRawRpcRule = {
  kind: "applyStatus",
  statusField: 2,
};

function ruled(
  service: string,
  rule: CoLocatedRustRawRpcRule,
  names: ReadonlyArray<string>,
): [string, CoLocatedRustRawRpcRule][] {
  return names.map((name) => [`${service}${name}`, rule]);
}

const RULES = new Map<string, CoLocatedRustRawRpcRule>([
  ...ruled(SYSTEM_SERVICE, FORWARD, [
    "GetVersion",
    "MigrateSchema",
    "GetDatabaseCharacteristics",
  ]),
  ...ruled(IDENTITY_SERVICE, WITHOUT_DATABASE, [
    "CreateIdentity",
    "DeriveIdentity",
    "CheckIdentity",
  ]),
  ...ruled(SYNC_SERVICE, FORWARD, [
    "GetSyncStatus",
    "SyncRequestDocumentSync",
    "SyncRequestAttachmentSync",
    "SyncWantGroupNames",
    "ClearRemoteSyncState",
    "OpenGroupName",
  ]),
  ...ruled(SYNC_SERVICE, STATUS, [
    "SyncStep",
    "SyncRefreshRootLane",
    "SyncPullDocumentPage",
    "SyncFetchPurgeProof",
    "SyncListDocumentAttachments",
    "SyncQueryContainerProjections",
  ]),
  ...ruled(REMOTE_SERVICE, STATUS, [
    "RemoteContainerMutation",
    "RemoteOrgWorkflow",
    "RemoteRootAdmin",
  ]),
  ...ruled(REMOTE_SERVICE, { ...STATUS, maySignOut: true }, [
    "RemoteAuthWorkflow",
  ]),
  ...ruled(REMOTE_SERVICE, FORWARD, [
    "TakeRemoteWorkflowResult",
    "SeedVerifyLocal",
  ]),
  ...ruled(REMOTE_SERVICE, LOCAL_SEED, [
    "SeedLocalContinuity",
    "SeedLocalSyncRefusals",
  ]),
  ...ruled(BILLING_SERVICE, FORWARD, ["ResolveBillingView"]),
  ...ruled(BILLING_SERVICE, STATUS, [
    "RemoteBillingWorkflow",
    "RemoteRootBillingAdmin",
  ]),
  ...ruled(CONTAINER_SERVICE, REMOTE_STATUS, [
    "DeleteContainer",
    "PurgeContainer",
    "EmptyTrash",
  ]),
  ...ruled(DOCUMENT_SERVICE, REMOTE_STATUS, ["PurgeDocument"]),
]);

/** Services whose every call needs a rule: an unlisted one is refused. */
const RULED_SERVICES = [
  IDENTITY_SERVICE,
  SYNC_SERVICE,
  SYSTEM_SERVICE,
  REMOTE_SERVICE,
  BILLING_SERVICE,
];

/**
 * The rule for one RPC method. The sync and system services hold the calls
 * the worker keeps, the identity service holds calls that need no database,
 * and the remote workflow and billing services hold the calls that answer with
 * a status or seed local data. A method of one of
 * them that is not listed is refused, so a call added later cannot skip the
 * seed gate or lose its status before it is given a rule here. Every other
 * service is forwarded.
 */
export function coLocatedRustRawRpcRule(
  method: string,
): CoLocatedRustRawRpcRule {
  const listed = RULES.get(method);
  if (listed !== undefined) {
    return listed;
  }
  return RULED_SERVICES.some((service) => method.startsWith(service))
    ? REFUSE
    : FORWARD;
}

const METHOD_TAG = 0x0a;
const PAYLOAD_TAG = 0x12;
// `ignoreBOM` keeps a leading byte-order mark in the string, so the method
// compared here is byte for byte the one the engine reads.
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function readLength(
  bytes: Uint8Array,
  start: number,
): { readonly value: number; readonly next: number } | null {
  let value = 0;
  let pos = start;
  for (let shift = 0; shift <= 28; shift += 7) {
    const byte = bytes[pos];
    if (byte === undefined || (shift === 28 && (byte & 0xf0) !== 0)) {
      return null;
    }
    pos += 1;
    value = (value | ((byte & 0x7f) << shift)) >>> 0;
    if ((byte & 0x80) === 0) {
      return { next: pos, value };
    }
  }
  return null;
}

/**
 * Reads the method of an encoded `tearleads.core.v1.RpcRequest`, or returns
 * `null` unless the frame is exactly one `method` field followed by at most
 * one `payload` field, the form `encodeRpcRequestWire` writes.
 *
 * Protobuf lets a field appear twice and keeps the last one, so a frame in
 * any other form could name one method here and run another in the engine.
 */
export function readCanonicalRpcRequestMethod(
  bytes: Uint8Array,
): string | null {
  if (bytes[0] !== METHOD_TAG) {
    return null;
  }
  const methodLength = readLength(bytes, 1);
  if (methodLength === null || methodLength.value === 0) {
    return null;
  }
  const methodEnd = methodLength.next + methodLength.value;
  if (methodEnd > bytes.byteLength) {
    return null;
  }
  if (methodEnd < bytes.byteLength) {
    if (bytes[methodEnd] !== PAYLOAD_TAG) {
      return null;
    }
    const payloadLength = readLength(bytes, methodEnd + 1);
    if (
      payloadLength === null ||
      payloadLength.next + payloadLength.value !== bytes.byteLength
    ) {
      return null;
    }
  }
  try {
    return UTF8.decode(bytes.subarray(methodLength.next, methodEnd));
  } catch {
    return null;
  }
}
