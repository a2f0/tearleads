import type { OrganizationPolicyHistory } from "@tearleads/client-sdk";
import type { Dispatch, SetStateAction } from "react";
import type { useOrgManagerActions } from "../../../stores/org-manager/OrgManagerProvider";
import {
  isSettledOrganizationPolicyHistoryPage,
  mergeOrganizationPolicyHistoryPage,
} from "../policy-history/organizationPolicyHistoryPages";

export type PolicyHistoryActions = Pick<
  ReturnType<typeof useOrgManagerActions>,
  "loadLocalPolicyHistory" | "loadPolicyHistory"
> &
  Partial<
    Pick<ReturnType<typeof useOrgManagerActions>, "loadLocalDirectoryAndGroups">
  >;

export interface PolicyHistoryLoadContext {
  readonly actions: PolicyHistoryActions;
  readonly clearOwnError: () => void;
  readonly isCurrentRequest: () => boolean;
  readonly markSettled: () => void;
  readonly onRetainedComplete: (complete: boolean) => void;
  readonly online: boolean;
  readonly setHistory: Dispatch<
    SetStateAction<OrganizationPolicyHistory | null>
  >;
  readonly supersedeLocalPaints: () => void;
}

const FAIL_CLOSED_POLICY_ERROR_CODES = new Set([
  "account_deleted",
  "account_suspended",
  "device_removed",
  "false_group_policy",
  "forbidden",
  "two_factor_required",
]);

function readObjectField(error: unknown, key: string): unknown {
  return typeof error === "object" && error !== null && key in error
    ? (error as Record<string, unknown>)[key]
    : undefined;
}

/**
 * Cryptographic, keying, protocol, access-denied (HTTP 403), and
 * account-removal refusals fail closed and must clear the displayed policy
 * history rather than keeping stale rows. Operational/transient failures
 * (timeouts, cancelled workflows, failed session setup, HTTP 5xx) retain the
 * already-verified local snapshot while surfacing the error banner.
 */
function isPolicyHistoryRefusal(error: unknown): boolean {
  const errorCode = readObjectField(error, "errorCode");
  if (
    typeof errorCode === "string" &&
    FAIL_CLOSED_POLICY_ERROR_CODES.has(errorCode)
  ) {
    return true;
  }
  const status = readObjectField(error, "status");
  if (status === 403) {
    return true;
  }
  const name = readObjectField(error, "name");
  return (
    name === "EngineRemoteWorkflowError" &&
    errorCode === null &&
    status === null
  );
}

export function applyMergedPolicyHistory(
  setHistory: Dispatch<SetStateAction<OrganizationPolicyHistory | null>>,
  page: OrganizationPolicyHistory,
  source: "local" | "remote",
): void {
  setHistory((previous) =>
    mergeOrganizationPolicyHistoryPage(previous, page, source),
  );
}

/**
 * Supersedes any in-flight local paint before clearing displayed history so a
 * mid-read `"org-policy-history"` paint cannot restore rows after a refusal,
 * authoritative purge, or local read failure.
 */
function clearPolicyHistory(ctx: PolicyHistoryLoadContext): void {
  ctx.supersedeLocalPaints();
  ctx.setHistory(null);
}

/**
 * `loadLocalPolicyHistory()` returns `null` both when SQLite was purged and
 * when the org read model has advanced to a head whose policy history is not
 * stored locally yet. Checking the durable local org read model distinguishes
 * them: only an absent read model is an authoritative purge.
 */
async function isLocalOrgReadModelPresent(
  actions: PolicyHistoryActions,
): Promise<boolean> {
  if (!actions.loadLocalDirectoryAndGroups) {
    return false;
  }
  return (await actions.loadLocalDirectoryAndGroups()) !== null;
}

/**
 * A null remote reconcile or transient failure is either a temporary inability
 * to fetch the latest head or an authoritative denial that purged SQLite.
 * Re-reading local history and the local org read model distinguishes them:
 * retained rows (or already-displayed rows when the new head is not stored
 * locally yet) stay painted; only an authoritative purge clears the view.
 * Returns whether the retained local snapshot is complete.
 */
async function resolveRetainedPolicyHistory(
  ctx: PolicyHistoryLoadContext,
): Promise<boolean> {
  const retained = await ctx.actions.loadLocalPolicyHistory();
  if (!ctx.isCurrentRequest()) {
    return false;
  }
  if (retained !== null) {
    applyMergedPolicyHistory(ctx.setHistory, retained, "local");
    return isSettledOrganizationPolicyHistoryPage(retained);
  }
  const present = await isLocalOrgReadModelPresent(ctx.actions);
  if (!ctx.isCurrentRequest()) {
    return false;
  }
  if (!present) {
    clearPolicyHistory(ctx);
  }
  return false;
}

async function handleRemotePolicyHistoryError(
  ctx: PolicyHistoryLoadContext,
  remoteError: unknown,
): Promise<never> {
  if (!ctx.isCurrentRequest()) {
    throw remoteError;
  }
  if (isPolicyHistoryRefusal(remoteError)) {
    clearPolicyHistory(ctx);
    ctx.onRetainedComplete(false);
    throw remoteError;
  }
  let retainedComplete = false;
  try {
    retainedComplete = await resolveRetainedPolicyHistory(ctx);
  } catch {
    if (ctx.isCurrentRequest()) {
      clearPolicyHistory(ctx);
    }
  }
  if (ctx.isCurrentRequest()) {
    ctx.onRetainedComplete(retainedComplete);
  }
  throw remoteError;
}

async function reconcileRemotePolicyHistory(
  ctx: PolicyHistoryLoadContext,
): Promise<boolean> {
  try {
    const remotePage = await ctx.actions.loadPolicyHistory();
    if (!ctx.isCurrentRequest()) {
      return false;
    }
    if (remotePage === null) {
      return await resolveRetainedPolicyHistory(ctx);
    }
    // Drop any earlier in-flight local paint triggered mid-read so a stale
    // `isComplete: false` snapshot cannot overwrite the settled remote page.
    ctx.supersedeLocalPaints();
    applyMergedPolicyHistory(ctx.setHistory, remotePage, "remote");
    ctx.clearOwnError();
    return isSettledOrganizationPolicyHistoryPage(remotePage);
  } catch (remoteError) {
    return handleRemotePolicyHistoryError(ctx, remoteError);
  }
}

export async function runLocalFirstPolicyHistoryLoad(
  ctx: PolicyHistoryLoadContext,
): Promise<boolean> {
  let localPage: OrganizationPolicyHistory | null;
  try {
    localPage = await ctx.actions.loadLocalPolicyHistory();
  } catch (localError) {
    if (ctx.isCurrentRequest()) {
      clearPolicyHistory(ctx);
    }
    throw localError;
  }
  if (!ctx.isCurrentRequest()) {
    return false;
  }
  if (localPage !== null) {
    applyMergedPolicyHistory(ctx.setHistory, localPage, "local");
    ctx.markSettled();
  }
  if (!ctx.online) {
    if (localPage !== null) {
      return isSettledOrganizationPolicyHistoryPage(localPage);
    }
    const present = await isLocalOrgReadModelPresent(ctx.actions);
    if (ctx.isCurrentRequest() && !present) {
      clearPolicyHistory(ctx);
    }
    return false;
  }
  return reconcileRemotePolicyHistory(ctx);
}
