import type { OrganizationPolicyHistory } from "@tearleads/client-sdk";
import { PRINCIPAL_DISPLAY_HISTORY_PAGE_SIZE } from "@tearleads/validators/response";
import { ORG_MANAGER_LABELS } from "../labels";

export function assertOrganizationPolicyHistoryPage(
  page: OrganizationPolicyHistory | null,
  organizationId: string,
  beforeVersion: number,
): void {
  if (
    !page ||
    page.organizationId !== organizationId ||
    page.principalId !== organizationId ||
    page.principalType !== "organization" ||
    page.entries.length === 0 ||
    page.entries.length > PRINCIPAL_DISPLAY_HISTORY_PAGE_SIZE ||
    page.entries.some(
      ({ version }, index) =>
        !Number.isSafeInteger(version) ||
        version < 1 ||
        version !== beforeVersion - 1 - index,
    ) ||
    page.nextBeforeVersion !==
      (page.entries.at(-1)?.version === 1 ? null : page.entries.at(-1)?.version)
  )
    throw new Error(ORG_MANAGER_LABELS.failedLoadOlderPolicyHistory);
}

export function appendOrganizationPolicyHistoryPage(
  previous: OrganizationPolicyHistory | null,
  page: OrganizationPolicyHistory | null,
  beforeVersion: number,
): OrganizationPolicyHistory | null {
  if (
    !previous ||
    !page ||
    previous.organizationId !== page.organizationId ||
    previous.nextBeforeVersion !== beforeVersion ||
    page.entries[0]?.version !== beforeVersion - 1
  )
    return previous;
  return { ...page, entries: [...previous.entries, ...page.entries] };
}

/**
 * Merges a newly read newest page of organization policy history into the
 * currently displayed pages:
 * - Never regresses a settled complete page for the exact same head back to an
 *   incomplete local snapshot (since SQLite does not persist withheld
 *   `"unavailable"` group markers).
 * - Preserves already-loaded contiguous older pages below the incoming page so
 *   live updates and progressive group hydration do not collapse pagination.
 */
export function mergeOrganizationPolicyHistoryPage(
  previous: OrganizationPolicyHistory | null,
  incoming: OrganizationPolicyHistory,
  source: "local" | "remote",
): OrganizationPolicyHistory {
  if (!previous || previous.organizationId !== incoming.organizationId) {
    return incoming;
  }
  if (source === "local") {
    if (incoming.entries.length === 0 && previous.entries.length > 0) {
      return previous;
    }
    const previousHead = previous.entries[0]?.stateHash;
    const incomingHead = incoming.entries[0]?.stateHash;
    if (
      previousHead !== undefined &&
      previousHead === incomingHead &&
      previous.isComplete !== false &&
      incoming.isComplete === false
    ) {
      return previous;
    }
  }
  const incomingOldest = incoming.entries.at(-1)?.version;
  if (
    incomingOldest !== undefined &&
    incoming.nextBeforeVersion === incomingOldest
  ) {
    const olderTail = previous.entries.filter(
      (entry) => entry.version < incomingOldest,
    );
    if (olderTail.length > 0 && olderTail[0]?.version === incomingOldest - 1) {
      return {
        ...incoming,
        entries: [...incoming.entries, ...olderTail],
        nextBeforeVersion: previous.nextBeforeVersion,
      };
    }
  }
  return incoming;
}
