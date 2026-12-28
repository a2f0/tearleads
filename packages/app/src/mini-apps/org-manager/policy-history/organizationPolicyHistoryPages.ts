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

export function isSettledOrganizationPolicyHistoryPage(
  page: OrganizationPolicyHistory,
): boolean {
  return (
    page.isComplete !== false &&
    page.entries.every(
      (entry) =>
        entry.groupChanges?.every(
          (change) => change.groupDetailsStatus !== "pending",
        ) ?? false,
    )
  );
}

function hasResolvedGroupDetails(
  changes: OrganizationPolicyHistory["entries"][number]["groupChanges"],
): boolean {
  return (
    changes !== null &&
    (changes.length === 0 ||
      changes.some((change) => change.groupDetailsStatus !== "pending"))
  );
}

type EntryGroupChanges =
  OrganizationPolicyHistory["entries"][number]["groupChanges"];

function mergeGroupChangesWithPrevious(
  existing: EntryGroupChanges,
  incoming: EntryGroupChanges,
): EntryGroupChanges {
  if (incoming === null) {
    return hasResolvedGroupDetails(existing) ? existing : null;
  }
  if (existing === null) {
    return incoming;
  }
  const existingById = new Map(
    existing.map((change) => [change.groupId, change]),
  );
  let changed = false;
  const merged = incoming.map((change) => {
    if (change.groupDetailsStatus !== "pending") {
      return change;
    }
    const previous = existingById.get(change.groupId);
    if (previous && previous.groupDetailsStatus !== "pending") {
      changed = true;
      return previous;
    }
    return change;
  });
  return changed ? merged : incoming;
}

/**
 * Preserves already-known resolved `groupChanges` (`ready` or `unavailable`)
 * from `previous` for matching `stateHash` entries across both local repaints
 * (for example a +1 head advance whose new directory has not landed yet) and
 * remote 503 fallbacks (`groupChanges: null`), and preserves per-group resolved
 * details when local SQLite reports `"pending"`, while letting purely
 * unhydrated `"pending"` shells settle to `null` on a remote fallback.
 */
function preserveKnownGroupChanges(
  previous: OrganizationPolicyHistory,
  incoming: OrganizationPolicyHistory,
): OrganizationPolicyHistory {
  const prevByHash = new Map(
    previous.entries.map((entry) => [entry.stateHash, entry]),
  );
  let changed = false;
  const entries = incoming.entries.map((entry) => {
    const existing = prevByHash.get(entry.stateHash);
    if (!existing) {
      return entry;
    }
    const groupChanges = mergeGroupChangesWithPrevious(
      existing.groupChanges,
      entry.groupChanges,
    );
    if (groupChanges === entry.groupChanges) {
      return entry;
    }
    changed = true;
    return { ...entry, groupChanges };
  });
  return changed ? { ...incoming, entries } : incoming;
}

function shouldKeepPreviousForLocal(
  previous: OrganizationPolicyHistory,
  incoming: OrganizationPolicyHistory,
): boolean {
  if (incoming.entries.length === 0 && previous.entries.length > 0) {
    return true;
  }
  const previousHead = previous.entries[0]?.stateHash;
  return (
    previousHead !== undefined &&
    previousHead === incoming.entries[0]?.stateHash &&
    isSettledOrganizationPolicyHistoryPage(previous) &&
    !isSettledOrganizationPolicyHistoryPage(incoming)
  );
}

function preserveContiguousOlderPages(
  previous: OrganizationPolicyHistory,
  incoming: OrganizationPolicyHistory,
): OrganizationPolicyHistory {
  const incomingOldest = incoming.entries.at(-1)?.version;
  if (
    incomingOldest === undefined ||
    incoming.nextBeforeVersion !== incomingOldest
  ) {
    return incoming;
  }
  const olderTail = previous.entries.filter(
    (entry) => entry.version < incomingOldest,
  );
  if (olderTail.length === 0 || olderTail[0]?.version !== incomingOldest - 1) {
    return incoming;
  }
  return {
    ...incoming,
    entries: [...incoming.entries, ...olderTail],
    nextBeforeVersion: previous.nextBeforeVersion,
  };
}

/**
 * Merges a newly read newest page of organization policy history into the
 * currently displayed pages:
 * - Never regresses a settled complete page for the exact same head back to an
 *   incomplete local snapshot (since SQLite does not persist withheld
 *   `"unavailable"` group markers).
 * - Never wipes already-loaded resolved group details across either a local
 *   +1 head repaint or a remote null-`groupChanges` fallback, while letting
 *   purely unhydrated `"pending"` shells settle to `null` and keeping
 *   null/`pending` entries eligible for subsequent progressive local repaints.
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
  if (source === "local" && shouldKeepPreviousForLocal(previous, incoming)) {
    return previous;
  }
  const normalizedIncoming = preserveKnownGroupChanges(previous, incoming);
  return preserveContiguousOlderPages(previous, normalizedIncoming);
}
