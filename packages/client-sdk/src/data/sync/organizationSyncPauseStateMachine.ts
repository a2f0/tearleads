/**
 * Per-organization pause / resume-catch-up state. Organizations absent from
 * the map are actively syncing with no owed reset crawl; paused and
 * resume-owed states are disjoint by construction.
 */
export type OrganizationSyncPauseEntryState =
  | { readonly status: "paused" }
  | { readonly status: "resumeOwed"; readonly nonce: string };

export type OrganizationSyncPauseMap = ReadonlyMap<
  string,
  OrganizationSyncPauseEntryState
>;

export type OrganizationSyncPauseEvent =
  | {
      readonly type: "loaded";
      readonly paused: ReadonlySet<string>;
      readonly resumeResets: ReadonlyMap<string, string>;
    }
  | {
      readonly type: "replaced";
      readonly paused: readonly string[];
      readonly resumed: readonly {
        readonly organizationId: string;
        readonly resumeNonce: string;
      }[];
    }
  | {
      readonly type: "cleared";
      readonly expectedResets: ReadonlyMap<string, string>;
    };

export const EMPTY_ORGANIZATION_SYNC_PAUSE_MAP: OrganizationSyncPauseMap =
  new Map();

function loadPauseMap(
  event: Extract<OrganizationSyncPauseEvent, { readonly type: "loaded" }>,
): OrganizationSyncPauseMap {
  const next = new Map<string, OrganizationSyncPauseEntryState>();
  for (const [organizationId, nonce] of event.resumeResets) {
    if (!event.paused.has(organizationId)) {
      next.set(organizationId, { nonce, status: "resumeOwed" });
    }
  }
  for (const organizationId of event.paused) {
    next.set(organizationId, { status: "paused" });
  }
  return next;
}

function replacePauseMap(
  state: OrganizationSyncPauseMap,
  event: Extract<OrganizationSyncPauseEvent, { readonly type: "replaced" }>,
): OrganizationSyncPauseMap {
  const next = new Map(state);
  for (const organizationId of event.paused) {
    next.set(organizationId, { status: "paused" });
  }
  for (const { organizationId, resumeNonce } of event.resumed) {
    next.set(organizationId, { nonce: resumeNonce, status: "resumeOwed" });
  }
  return next;
}

function clearPauseMap(
  state: OrganizationSyncPauseMap,
  event: Extract<OrganizationSyncPauseEvent, { readonly type: "cleared" }>,
): OrganizationSyncPauseMap {
  const next = new Map(state);
  for (const [organizationId, nonce] of event.expectedResets) {
    const entry = next.get(organizationId);
    if (entry?.status === "resumeOwed" && entry.nonce === nonce) {
      next.delete(organizationId);
    }
  }
  return next;
}

export function transitionOrganizationSyncPauseMap(
  state: OrganizationSyncPauseMap,
  event: OrganizationSyncPauseEvent,
): OrganizationSyncPauseMap {
  switch (event.type) {
    case "loaded":
      return loadPauseMap(event);
    case "replaced":
      return replacePauseMap(state, event);
    case "cleared":
      return clearPauseMap(state, event);
  }
}

export function selectPausedOrganizationIds(
  state: OrganizationSyncPauseMap,
): ReadonlySet<string> {
  const paused = new Set<string>();
  for (const [organizationId, entry] of state) {
    if (entry.status === "paused") paused.add(organizationId);
  }
  return paused;
}

export function selectPendingResumeResets(
  state: OrganizationSyncPauseMap,
): ReadonlyMap<string, string> {
  const resets = new Map<string, string>();
  for (const [organizationId, entry] of state) {
    if (entry.status === "resumeOwed") resets.set(organizationId, entry.nonce);
  }
  return resets;
}
