import type {
  OrganizationBillingHistoryResponse,
  OrganizationBillingManagementUrlResponse,
  OrganizationBillingResponse,
  OrganizationBillingStatus,
  OrganizationBillingSubscriptionSource,
} from "@tearleads/validators/response";

/** Per-organization sync-billing snapshot (the server wire shape). */
export type OrganizationBilling = OrganizationBillingResponse;

/** Per-organization billing lifecycle history (the server wire shape). */
export type OrganizationBillingHistory = OrganizationBillingHistoryResponse;

/** One lifecycle event in an organization's billing history, newest first. */
export type OrganizationBillingHistoryEntry =
  OrganizationBillingHistoryResponse["entries"][number];

/** Per-organization subscription-management URL (the server wire shape). */
export type OrganizationBillingManagementUrl =
  OrganizationBillingManagementUrlResponse;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Client-side projection of a billing snapshot for display and gating. */
export interface OrganizationBillingView {
  readonly status: OrganizationBillingStatus;
  /** Whether the org may sync right now (mirrors the server's organizationCanSync). */
  readonly canSync: boolean;
  /** Free, on-device only (status "local"). */
  readonly isLocal: boolean;
  /** Actively in a non-expired free trial. */
  readonly isTrialing: boolean;
  /** Active paid subscription within its current period. */
  readonly isActive: boolean;
  /** Whole days left in the trial (ceil, floored at 0); null unless trialing. */
  readonly trialDaysRemaining: number | null;
  readonly trialEndsAtMs: number | null;
  readonly currentPeriodStartsAtMs: number | null;
  readonly currentPeriodEndsAtMs: number | null;
  readonly seatCount: number;
  readonly assignedSeatCount: number;
  readonly currentUserHasSyncSeat: boolean;
  /** The organization is entitled to sync, but this identity has no assigned seat. */
  readonly syncSeatUnavailable: boolean;
  /** Scheduled tier not effective yet: a native store change, or the smaller plan a Stripe subscription renews at. */
  readonly pendingSeatCount: number | null;
  /** A retained Stripe subscription can be cancelled, including during native ownership. */
  readonly canCancelDirectly: boolean;
  /** Store of record for the bound subscription, or null when none binds. */
  readonly subscriptionSource: OrganizationBillingSubscriptionSource | null;
  /** Sync is expected but currently off (lapsed/disabled) — prompt to fix. */
  readonly needsAttention: boolean;
}

function parseIsoMs(value: string | null): number | null {
  if (value === null) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Resolve a billing snapshot into a display/gating view. Mirrors the server's
 * `organizationCanSync` so the client shows the same "can this org sync?" answer
 * the server enforces — the server stays the source of truth via the 402 gate;
 * this is only for presentation.
 */
export function resolveOrganizationBillingView(
  billing: OrganizationBilling,
  nowMs: number,
): OrganizationBillingView {
  const trialEndsAtMs = parseIsoMs(billing.trialEndsAt);
  const currentPeriodStartsAtMs = parseIsoMs(billing.currentPeriodStartsAt);
  const currentPeriodEndsAtMs = parseIsoMs(billing.currentPeriodEndsAt);

  const isActive =
    billing.status === "active" &&
    (currentPeriodEndsAtMs === null || currentPeriodEndsAtMs > nowMs);
  const isTrialing =
    billing.status === "trialing" &&
    trialEndsAtMs !== null &&
    trialEndsAtMs > nowMs;
  const organizationCanSync = isActive || isTrialing;
  const canSync = organizationCanSync && billing.currentUserHasSyncSeat;
  const isLocal = billing.status === "local";

  const trialDaysRemaining =
    billing.status === "trialing" && trialEndsAtMs !== null
      ? Math.max(0, Math.ceil((trialEndsAtMs - nowMs) / DAY_MS))
      : null;

  return {
    status: billing.status,
    canSync,
    isLocal,
    isTrialing,
    isActive,
    trialDaysRemaining,
    trialEndsAtMs,
    currentPeriodStartsAtMs,
    currentPeriodEndsAtMs,
    seatCount: billing.seatCount,
    assignedSeatCount: billing.assignedSeatCount,
    currentUserHasSyncSeat: billing.currentUserHasSyncSeat,
    syncSeatUnavailable: organizationCanSync && !billing.currentUserHasSyncSeat,
    pendingSeatCount: billing.pendingSeatCount,
    subscriptionSource: billing.subscriptionSource,
    canCancelDirectly: billing.canCancelDirectly,
    needsAttention: !isLocal && !canSync,
  };
}
