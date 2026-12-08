import {
  type ContainerNode,
  getOrCreateDomainSyncCoordinator,
  type OrganizationMembership,
} from "@tearleads/client-sdk";
import {
  createSeedAbortError,
  type SeedSession,
  sleepWithAbort,
  throwIfSeedAborted,
} from "./seedSession";

const POLL_INTERVAL_MS = 25;

export interface LoadedFolderTree {
  readonly memberships: readonly OrganizationMembership[];
  readonly nodes: readonly ContainerNode[];
}

async function until(
  check: () => boolean,
  label: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    throwIfSeedAborted(signal);
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}.`);
    }
    await sleepWithAbort(POLL_INTERVAL_MS, signal);
  }
}

async function beforeDeadline<T>(
  work: Promise<T>,
  deadline: number,
  label: string,
  signal: AbortSignal,
): Promise<T> {
  throwIfSeedAborted(signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Timed out waiting for ${label}.`)),
      Math.max(0, deadline - Date.now()),
    );
    onAbort = () => reject(createSeedAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

async function assertNoFailedFolderPulls(session: SeedSession): Promise<void> {
  const pending = await session.sdk.containerContents
    .documentQueries()
    .listPendingDownloads();
  const failed = pending.filter(
    (item) => item.objectKind === "container" && item.lastError !== null,
  );
  if (failed.length > 0) {
    throw new Error(
      `Could not load ${failed.length} folder(s) from the API: ${failed[0]?.lastError}`,
    );
  }
}

function selectOrganization(
  session: SeedSession,
  memberships: readonly OrganizationMembership[],
  organizationId: string,
): void {
  const membership = memberships.find(
    (candidate) => candidate.organizationId === organizationId,
  );
  if (!membership) {
    throw new Error(`You are not a member of organization ${organizationId}.`);
  }
  // A paused organization's sync is held, so what this run could list would
  // be nothing, or whatever an earlier run saved before the pause. A pause on
  // the personal organization holds only the devices it was chosen on, never
  // this run.
  if (membership.syncPaused && !membership.isPersonalOrganizationOwner) {
    throw new Error(
      `Sync of organization ${organizationId} is paused for your devices; resume it in the app to list it here.`,
    );
  }
  session.sdk.session.setOrganizationId(organizationId);
}

/**
 * Pulls the signed-in organization's folders from the API into this run's
 * database and waits, within `timeoutMs` overall, until every sync lane is
 * idle. Fails rather than return a partial tree when any request failed.
 */
export async function loadFolderTree(
  session: SeedSession,
  options: {
    /** Makes this organization active after checking it is not paused. */
    readonly organizationId?: string | undefined;
    readonly timeoutMs?: number;
  } = {},
): Promise<LoadedFolderTree> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const { sdk, signal, tracer } = session;
  throwIfSeedAborted(signal);
  const deadline = Date.now() + timeoutMs;
  // Apply the user's per-organization sync pauses before anything pulls, so a
  // paused organization's content is not downloaded.
  const memberships = await tracer.span("read memberships", () =>
    beforeDeadline(
      sdk.organizations.memberships.refresh(),
      deadline,
      "organization memberships",
      signal,
    ),
  );
  if (!memberships) {
    throw new Error("Could not read organization memberships from the API.");
  }
  if (options.organizationId) {
    selectOrganization(session, memberships, options.organizationId);
  }
  // Trace the lanes of the scope the pulls run in, after any switch.
  const stopSyncTrace = session.traceSync?.(sdk, tracer);
  try {
    const nodes = await pullFolders(session, deadline);
    tracer.event(`folder tree holds ${nodes.length} folder(s)`);
    return { memberships, nodes };
  } finally {
    stopSyncTrace?.();
  }
}

async function pullFolders(
  session: SeedSession,
  deadline: number,
): Promise<readonly ContainerNode[]> {
  const { sdk, signal, tracer } = session;
  const store = sdk.containerContents.openTree();
  store.updateRuntime(sdk.containerContents.workflowRuntime());
  await tracer.span("open local folder tree", () =>
    until(
      () => store.getSnapshot().ready,
      "the folder tree",
      deadline - Date.now(),
      signal,
    ),
  );
  const listed = await tracer.span("list folders", () =>
    beforeDeadline(store.refresh(), deadline, "folders", signal),
  );
  if (!listed) {
    throw new Error("Could not load folders from the API.");
  }
  // `refresh` resolves once the listing is applied; folder metadata and
  // deeper lanes keep pulling on the sync coordinator.
  const coordinator = getOrCreateDomainSyncCoordinator(
    sdk.runtime.input().state.domainScope,
  );
  const idle = await tracer.span("pull folder metadata (sync idle)", () =>
    beforeDeadline(
      coordinator.waitForIdle({
        timeoutMs: Math.max(0, deadline - Date.now()),
      }),
      deadline,
      "folders to finish loading",
      signal,
    ),
  );
  if (!idle) {
    throw new Error("Timed out waiting for folders to finish loading.");
  }
  throwIfSeedAborted(signal);
  session.assertNoFailures();
  await assertNoFailedFolderPulls(session);
  return store.getSnapshot().nodes;
}

/** `name`, or `name (2)`, `name (3)`, ... when a sibling already has it. */
export function uniqueFolderName(
  name: string,
  siblingNames: ReadonlySet<string>,
): string {
  if (!siblingNames.has(name)) return name;
  for (let suffix = 2; ; suffix++) {
    const candidate = `${name} (${suffix})`;
    if (!siblingNames.has(candidate)) return candidate;
  }
}
