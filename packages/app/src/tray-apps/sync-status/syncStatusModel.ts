import type {
  DatabaseStatus,
  OrganizationBillingView,
  PendingWriteQueueItem,
} from "@tearleads/client-sdk";
import type { EngineUnsavedDocuments } from "@tearleads/client-sdk/engine-workflows";
import type { EngineWaitReason } from "@tearleads/client-sdk/sqlite";
import { formatSyncLaneError } from "../../components/shared/syncRefusalLabels";

// The states the Sync Status tray app can be in. `inactive` outranks
// everything: with no identity on this device yet, or its keys locked, there is
// no local data to read or sync until the user acts, so waiting for the queue's
// first read would leave the indicator "checking" forever. A change in an open
// document that is not stored on this device comes next, as `error` or
// `pending`: it is lost when the app closes. `billing` outranks everything
// else: when the org cannot sync because billing lapsed, that is the reason
// nothing flushes, so it is the more useful thing to surface than a queued
// write count. `error` outranks `offline`/`reconnecting`/`pending`: a
// durable write refusal or non-transient lane refusal will not fix itself when
// connectivity returns. `offline` covers a disconnected device calmly without
// showing a misleading green dot or an alarming red pending dot. `reconnecting`
// covers sustained transient inability to reach the server after the grace
// window expires. `pending` covers local changes waiting or uploading while
// online (calm blue, never red). `syncing` is active sync with nothing local
// waiting, including the brief grace window on transient blips.
export type SyncStatus =
  | "inactive"
  | "loading"
  | "synced"
  | "syncing"
  | "pending"
  | "offline"
  | "reconnecting"
  | "error"
  | "billing";

type BillingStatus = OrganizationBillingView["status"];

/**
 * Why this device's data cannot be read at all, so nothing syncs until the
 * user acts: it has no identity yet (first launch, or after a device reset),
 * its keys are locked behind the PIN, another tab holds the database with a
 * different version of the app, or the database engine stopped.
 */
export type SyncUnavailableReason =
  | "no-identity"
  | "locked"
  | "other-version"
  | "stopped";

export function resolveSyncUnavailableReason(input: {
  readonly databaseStatus: DatabaseStatus;
  /** Why the engine does not serve this tab, if it does not. */
  readonly engineWait: EngineWaitReason | null;
  readonly hasIdentity: boolean;
  /** The stored identity has been looked for. */
  readonly identityRestoreSettled: boolean;
  /** A switch is under way, which clears the keys before the next arrive. */
  readonly identityTransitionInFlight: boolean;
  readonly isLocked: boolean;
}): SyncUnavailableReason | null {
  // Before the status: an open database stays "ready" when its engine is gone.
  if (input.engineWait !== null && input.engineWait !== "busy") {
    return input.engineWait;
  }
  if (input.databaseStatus === "ready") return null;
  if (input.isLocked) return "locked";
  // A database that failed to open is retried a few times on its own
  // (`useEnsureDatabaseForIdentity`), and nothing here tells a retry from a
  // boot that gave up, so it reads as still checking, as it did before.
  if (input.databaseStatus === "error") return null;
  // Until the stored identity is found, or while a switch opens the next
  // one, the database is still on its way.
  if (!input.identityRestoreSettled || input.identityTransitionInFlight) {
    return null;
  }
  return input.hasIdentity ? null : "no-identity";
}

// Aggregate unflushed-operation count across the durable write queue — the exact
// figure the Explorer Write Queue panel derives (sum of every queued item's
// per-operation counts). `> 0` means there is local data not yet synced. Errored
// and blocked operations are counted too: they are still unflushed, so the
// indicator deliberately treats a stuck write as "pending" (calm blue, or red
// once terminally errored) rather than hiding it.
export function countPendingWrites(
  items: ReadonlyArray<PendingWriteQueueItem>,
): number {
  return items.reduce(
    (total, item) =>
      total +
      item.operations.reduce(
        (operationTotal, operation) => operationTotal + operation.count,
        0,
      ),
    0,
  );
}

/** One read of the write queue, reduced to what the indicator needs. */
export interface PendingWriteQueueSummary {
  /** Aggregate unflushed write-operation count (see `countPendingWrites`). */
  readonly count: number;
  /** Queue items whose last submission failed terminally (status `error`). */
  readonly failedCount: number;
  /** The first failed item's recorded error, for the tooltip/popover. */
  readonly firstError: string | null;
  /**
   * Queue items waiting on something else (status `blocked`), which running
   * sync does not send.
   */
  readonly blockedCount: number;
  /** Queue items waiting for confirmation of a changed folder location. */
  readonly heldPlaceCount?: number | undefined;
  /** Queue items blocked waiting for two-factor authentication. */
  readonly twoFactorRequiredCount: number;
  /** The organizations the queued items belong to, each once. */
  readonly organizationIds: ReadonlyArray<string>;
}

function itemRequiresTwoFactor(item: PendingWriteQueueItem): boolean {
  return (
    item.primaryRefusalCode === "two_factor_required" ||
    item.operations.some((op) => op.refusalCode === "two_factor_required")
  );
}

export function summarizePendingWrites(
  items: ReadonlyArray<PendingWriteQueueItem>,
): PendingWriteQueueSummary {
  const failedItems = items.filter((item) => item.status === "error");
  const organizationIds = new Set<string>();
  for (const item of items) {
    if (item.organizationId !== null) organizationIds.add(item.organizationId);
  }
  const firstError =
    failedItems
      .flatMap((item) =>
        item.operations.flatMap((operation) =>
          operation.lastError ? [operation.lastError] : [],
        ),
      )
      .at(0) ?? null;
  return {
    blockedCount: items.filter((item) => item.status === "blocked").length,
    count: countPendingWrites(items),
    failedCount: failedItems.length,
    firstError,
    heldPlaceCount: items.filter((item) => item.heldPlace !== undefined).length,
    organizationIds: [...organizationIds],
    twoFactorRequiredCount: items.filter(itemRequiresTwoFactor).length,
  };
}

/**
 * Which organization's billing paused sync. The shared billing snapshot only
 * covers the active org, so a block on any other org is known only from its 402
 * (see `SyncBillingGate`) and cannot name a billing status.
 */
export type BillingBlockScope = "active" | "other";

/** Whose billing paused sync: the active org's lapse is the more specific. */
export function selectBillingBlock(
  activeOrganizationBlocked: boolean,
  otherOrganizationBlocked: boolean,
): BillingBlockScope | null {
  if (activeOrganizationBlocked) return "active";
  return otherOrganizationBlocked ? "other" : null;
}

interface SyncStatusInput {
  /** Why nothing on this device can sync until the user acts, if so. */
  readonly unavailableReason: SyncUnavailableReason | null;
  /**
   * Billing lapsed for the active org (expired trial or disabled) so
   * sync is paused. Excludes the free "local" org, which is not trying to sync
   * and must not raise a warning. Mirrors `OrganizationBillingView.needsAttention`.
   */
  readonly billingNeedsAttention: boolean;
  /**
   * A non-active organization's sync is billing-blocked. The write queue is
   * identity-wide, so that org's writes strand in the same queue this indicator
   * counts — without this the block would surface as an unexplained "pending"
   * dot, since the billing snapshot only sees the active org.
   */
  readonly otherOrganizationBillingBlocked: boolean;
  /** The local write queue has been read at least once (database ready + settled). */
  readonly ready: boolean;
  /** Aggregate count of unflushed write operations (see `countPendingWrites`). */
  readonly pendingWriteCount: number;
  /** Queue items whose last submission failed terminally (status `error`). */
  readonly failedWriteCount: number;
  /** Whether open documents hold changes that are not stored here. */
  readonly unsavedDocuments: EngineUnsavedDocuments;
  /** Why the latest write-queue read failed, or null when it succeeded. */
  readonly queueReadError: string | null;
  /** Sync tasks failing now; zero while offline, where failures are expected. */
  readonly failedLaneCount: number;
  /** Whether the device reports connectivity (defaults to `true` when omitted). */
  readonly online?: boolean | undefined;
  /** Quiet transient retries persisted past the reconnect grace window. */
  readonly reconnecting?: boolean | undefined;
  /** Sync work has been running for a moment (see `useHeldSyncActivity`). */
  readonly syncActive: boolean;
}

export function resolveSyncStatus(input: SyncStatusInput): SyncStatus {
  if (input.unavailableReason !== null) return "inactive";
  // The write queue cannot count a change that never reached the database.
  if (input.unsavedDocuments === "failed") return "error";
  if (input.unsavedDocuments === "waiting") return "pending";
  if (input.billingNeedsAttention || input.otherOrganizationBillingBlocked) {
    return "billing";
  }
  if (input.queueReadError !== null) {
    return "error";
  }
  if (!input.ready) {
    return "loading";
  }
  if (input.failedWriteCount > 0 || input.failedLaneCount > 0) {
    return "error";
  }
  if (input.online === false) {
    return "offline";
  }
  if (input.reconnecting === true) {
    return "reconnecting";
  }
  if (input.pendingWriteCount > 0) {
    return "pending";
  }
  return input.syncActive ? "syncing" : "synced";
}

export const SYNC_STATUS_OFFLINE_SYNCED_LABEL = "Offline — all changes synced";

const SYNC_STATUS_LABELS = {
  noIdentity: "Not syncing — this device has no identity yet",
  locked: "Not syncing — this device is locked",
  otherVersion: "Not syncing — another tab uses a different version",
  stopped: "Not syncing — the local database stopped",
  loading: "Checking sync status…",
  unsavedFailed: "Changes in an open document are not saved",
  unsavedWaiting: "Changes in an open document are not saved yet",
  synced: "All changes synced",
  syncing: "Syncing updates…",
  offlineSynced: SYNC_STATUS_OFFLINE_SYNCED_LABEL,
  offlinePendingOne: "Offline — 1 change saved on this device",
  offlinePendingPrefix: "Offline —",
  offlinePendingOther: "changes saved on this device",
  reconnectingIdle: "Trouble syncing — retrying automatically",
  reconnectingPendingOne: "Trouble syncing — 1 change waiting",
  reconnectingPendingPrefix: "Trouble syncing —",
  reconnectingPendingOther: "changes waiting",
  pendingOne: "1 change not yet synced",
  pendingOther: "changes not yet synced",
  pendingSyncingOne: "Syncing 1 change…",
  pendingSyncingPrefix: "Syncing",
  pendingSyncingOther: "changes…",
  errorOne: "1 change failed to sync",
  errorOther: "changes failed to sync",
  laneErrorOne: "1 sync task failed",
  laneErrorOther: "sync tasks failed",
  queueReadFailed: "Unable to check sync status",
  offlineSuffix: " (offline)",
  syncPausedSuffix: " (sync is paused for an organization)",
  billingTrialEnded:
    "Free trial ended — sync paused. Update billing to resume.",
  billingDisabled:
    "Subscription disabled — sync paused. Update billing to resume.",
  billingGeneric: "Sync paused — billing needs attention.",
  billingOtherOrganization:
    "Sync paused for another organization — billing needs attention.",
} as const;

function describeBillingBlock(status: BillingStatus | null): string {
  switch (status) {
    // `needsAttention` with a still-"trialing" status means the trial window
    // elapsed without converting — i.e. the free trial expired.
    case "trialing":
      return SYNC_STATUS_LABELS.billingTrialEnded;
    case "disabled":
      return SYNC_STATUS_LABELS.billingDisabled;
    default:
      return SYNC_STATUS_LABELS.billingGeneric;
  }
}

interface SyncStatusDescriptionInput {
  readonly status: SyncStatus;
  readonly unavailableReason: SyncUnavailableReason | null;
  readonly pendingWriteCount: number;
  readonly failedWriteCount: number;
  readonly unsavedDocuments: EngineUnsavedDocuments;
  readonly firstWriteError: string | null;
  readonly queueReadError: string | null;
  readonly failedLaneCount: number;
  /** The first failed sync task's recorded error. */
  readonly firstLaneError: string | null;
  /** Sync work has been running for a moment (see `useHeldSyncActivity`). */
  readonly syncActive: boolean;
  readonly online: boolean;
  /**
   * The user paused some organization's sync on this device. Its content is
   * not pulled, so "All changes synced" names the pause rather than reading
   * as complete.
   */
  readonly syncPaused: boolean;
  /**
   * Some queued write belongs to a paused organization. Only then does a
   * pending status name the pause: writes for other organizations still send.
   */
  readonly writesPaused: boolean;
  /** Queued items waiting on something else, which running sync skips. */
  readonly blockedWriteCount: number;
  readonly billingStatus: BillingStatus | null;
  /** Whose billing paused sync; only read when `status` is `billing`. */
  readonly billingBlockScope: BillingBlockScope;
}

// What holds sync back on this device, if anything: offline is the nearer
// reason, since nothing would send even without a pause.
export function describeSyncHold(input: {
  readonly online: boolean;
  readonly syncPaused: boolean;
}): string {
  if (!input.online) return SYNC_STATUS_LABELS.offlineSuffix;
  return input.syncPaused ? SYNC_STATUS_LABELS.syncPausedSuffix : "";
}

// What holds the queued writes back. A pause on an organization none of them
// belong to holds nothing, so naming it would blame it for the wait; the
// popover lists it instead.
function describeWriteHold(input: SyncStatusDescriptionInput): string {
  if (!input.online) return SYNC_STATUS_LABELS.offlineSuffix;
  return input.writesPaused ? SYNC_STATUS_LABELS.syncPausedSuffix : "";
}

function describeFailure(input: SyncStatusDescriptionInput): string {
  // A failed queue read outranks the failed-write count, which is only the
  // last successful read's and may be stale.
  if (input.queueReadError !== null) {
    return `${SYNC_STATUS_LABELS.queueReadFailed} — ${input.queueReadError}`;
  }
  const writes = input.failedWriteCount > 0;
  const count = writes ? input.failedWriteCount : input.failedLaneCount;
  const base =
    count === 1
      ? writes
        ? SYNC_STATUS_LABELS.errorOne
        : SYNC_STATUS_LABELS.laneErrorOne
      : `${count} ${writes ? SYNC_STATUS_LABELS.errorOther : SYNC_STATUS_LABELS.laneErrorOther}`;
  // The recorded failure (e.g. "Write access denied by the server (403)") is
  // the actionable part, so it rides along in the same label. Closed lane
  // refusal wire codes (such as `server_rejected`) are humanized here.
  const reason = writes
    ? input.firstWriteError
    : input.firstLaneError
      ? formatSyncLaneError(input.firstLaneError)
      : null;
  return reason ? `${base} — ${reason}` : base;
}

function describeCountedStatus(
  count: number,
  labels: {
    readonly zero: string;
    readonly one: string;
    readonly prefix: string;
    readonly other: string;
  },
): string {
  if (count === 0) return labels.zero;
  return count === 1 ? labels.one : `${labels.prefix} ${count} ${labels.other}`;
}

function describePendingCount(input: SyncStatusDescriptionInput): string {
  const count = input.pendingWriteCount;
  // Running sync sends the queued writes unless some wait on a pause or on
  // something else; then they read as waiting, whatever else runs. (A write
  // whose last attempt failed is already the `error` status.)
  const sending =
    input.syncActive && !input.writesPaused && input.blockedWriteCount === 0;
  if (sending) {
    return count === 1
      ? SYNC_STATUS_LABELS.pendingSyncingOne
      : `${SYNC_STATUS_LABELS.pendingSyncingPrefix} ${count} ${SYNC_STATUS_LABELS.pendingSyncingOther}`;
  }
  return count === 1
    ? SYNC_STATUS_LABELS.pendingOne
    : `${count} ${SYNC_STATUS_LABELS.pendingOther}`;
}

function describeUnavailable(reason: SyncUnavailableReason | null): string {
  switch (reason) {
    case "locked":
      return SYNC_STATUS_LABELS.locked;
    case "other-version":
      return SYNC_STATUS_LABELS.otherVersion;
    case "stopped":
      return SYNC_STATUS_LABELS.stopped;
    default:
      return SYNC_STATUS_LABELS.noIdentity;
  }
}

/** Human-readable tooltip / accessible label for the current status. */
export function describeSyncStatus(input: SyncStatusDescriptionInput): string {
  if (input.status === "inactive") {
    return describeUnavailable(input.unavailableReason);
  }
  if (input.unsavedDocuments !== "none") {
    return input.unsavedDocuments === "failed"
      ? SYNC_STATUS_LABELS.unsavedFailed
      : SYNC_STATUS_LABELS.unsavedWaiting;
  }
  switch (input.status) {
    case "loading":
      return SYNC_STATUS_LABELS.loading;
    case "synced":
      return `${SYNC_STATUS_LABELS.synced}${describeSyncHold(input)}`;
    case "syncing":
      return `${SYNC_STATUS_LABELS.syncing}${describeSyncHold(input)}`;
    case "billing":
      return input.billingBlockScope === "other"
        ? SYNC_STATUS_LABELS.billingOtherOrganization
        : describeBillingBlock(input.billingStatus);
    case "offline":
      return describeCountedStatus(input.pendingWriteCount, {
        one: SYNC_STATUS_LABELS.offlinePendingOne,
        other: SYNC_STATUS_LABELS.offlinePendingOther,
        prefix: SYNC_STATUS_LABELS.offlinePendingPrefix,
        zero: SYNC_STATUS_LABELS.offlineSynced,
      });
    case "reconnecting":
      return describeCountedStatus(input.pendingWriteCount, {
        one: SYNC_STATUS_LABELS.reconnectingPendingOne,
        other: SYNC_STATUS_LABELS.reconnectingPendingOther,
        prefix: SYNC_STATUS_LABELS.reconnectingPendingPrefix,
        zero: SYNC_STATUS_LABELS.reconnectingIdle,
      });
    case "error":
      return describeFailure(input);
    case "pending":
      return `${describePendingCount(input)}${describeWriteHold(input)}`;
  }
}
