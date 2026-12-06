import {
  getOrCreateDomainSyncCoordinator,
  type Tearleads,
} from "@tearleads/client-sdk";
import type { DatabasePersistenceMode } from "@tearleads/client-sdk/sqlite";
import { openReadyContainerTree } from "../../document-types/continuity/contactsContainer";
import {
  type ContinuityAssetReader,
  loadContinuityAssetsFromReader,
} from "../../document-types/continuity/continuityAssets";
import { captureContinuityScope } from "../../document-types/continuity/continuityScope";
import { createContinuityAssetFetcher } from "./continuityAssetFetcher";
import { createLiveSeedSession } from "./liveSeedSession";
import { deriveSeedUuid } from "./seedAccount";
import { seedContinuityOwner } from "./seedContinuityOwner";
import {
  type SeedProgressCallback,
  type SeedSession,
  throwIfSeedAborted,
} from "./seedSession";
import { seedSyncRefusalsLocalState } from "./seedSyncRefusalsLocal";
import {
  SYNC_REFUSALS_NAMESPACE,
  seedSyncRefusalsOwnerRemote,
} from "./seedSyncRefusalsRemote";

const SYNC_DRAIN_TIMEOUT_MS = 30_000;

const BROWSER_SYNC_REFUSALS_GUIDE_TEXT = [
  "Sync Refusals Guide",
  "",
  "This workspace was seeded in the browser so you can inspect every sync",
  "refusal, Trash, and Recovery surface:",
  "",
  "1. Live remote fixtures (survive full online sync):",
  "   - Trash: Trashed Refusal Note and Trashed Refusal Folder -> Archived Trashed Note.",
  "",
  "2. Local refusal, notice, and recovery fixtures (inert online):",
  "   - Recovery: Active-org orphan, detached-org orphan, detached retained folder,",
  "     detached pending folder move, remotely_purged with preserved offline edits,",
  "     and a device-local container_move_reverted notice.",
  "   - Sync Refusals folder: three refused document moves (move_access_denied,",
  "     move_partially_applied, destination_deleted), empty discardable",
  "     Blocked Folder: Foreign Parent (foreign_container_create), and held",
  "     Blocked Folder: Path Too Deep (path_too_deep) containing write_access_denied,",
  "     two_factor_required, request_too_large, rekey_attempts_exhausted, and",
  "     incoming_update_quarantined (2 voided updates + 1 peer preemption).",
].join("\n");

export interface BrowserSeedOutcome {
  readonly details: readonly string[];
  readonly summary: string;
}

export interface BrowserDatabaseReopener {
  readonly clearWorker: () => void;
  readonly ensureIdentityReady: (signingFingerprint: string) => Promise<void>;
  readonly persistenceMode?: DatabasePersistenceMode | undefined;
}

interface ResolvedLocalRefusalTarget {
  readonly organizationId: string;
  readonly placedInRoot: boolean;
  readonly rootId: string;
  readonly signingPrivateKey: Uint8Array;
  readonly targetFolderId: string;
}

function plural(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

export interface RunBrowserContinuitySeedInput {
  /** Override the default HTTP asset fetcher (used in tests). */
  readonly assetReader?: ContinuityAssetReader | undefined;
  readonly continuityAssetsUrl: string;
  readonly log?: ((message: string) => void) | undefined;
  readonly onProgress?: SeedProgressCallback | undefined;
  readonly peerLabel?: string | undefined;
  readonly sdk: Tearleads;
  readonly shareFoldersWithUserId?: string | null | undefined;
  readonly signal: AbortSignal;
}

export async function runBrowserContinuitySeed(
  input: RunBrowserContinuitySeedInput,
): Promise<BrowserSeedOutcome> {
  const { log, onProgress, sdk, signal } = input;
  throwIfSeedAborted(signal);
  onProgress?.({ step: "Downloading and verifying Continuity dataset" });
  const reader =
    input.assetReader ??
    createContinuityAssetFetcher(input.continuityAssetsUrl, signal);
  const assets = await loadContinuityAssetsFromReader(reader);
  throwIfSeedAborted(signal);

  const session = createLiveSeedSession({ log, sdk, signal });
  const result = await seedContinuityOwner(session, {
    assets,
    onProgress,
    shareFoldersWithUserId: input.shareFoldersWithUserId,
  });
  throwIfSeedAborted(signal);

  const details: string[] = [
    `Synced ${plural(result.synced, "root document")} (contacts, notes, and files).`,
  ];
  if (result.purged > 0) {
    details.push(
      `Skipped ${plural(result.purged, "permanently deleted document")}.`,
    );
  }
  if (result.folders > 0) {
    const contents = [
      plural(result.notes, "note"),
      plural(result.files, "file"),
      ...(result.calendars > 0 ? [plural(result.calendars, "calendar")] : []),
    ];
    details.push(
      `Seeded ${plural(result.folders, "folder")} with ${contents.join(", ")}.`,
    );
  }
  if (result.sharedFolders > 0) {
    const peerName = input.peerLabel ?? "peer";
    details.push(
      `Shared ${plural(result.sharedFolders, "folder")} with ${peerName}.`,
    );
  }
  if (result.left > 0) {
    details.push(
      `Left ${plural(result.left, "moved seeded folder")} unchanged.`,
    );
  }

  return {
    details,
    summary: `Seeded Continuity dataset (${plural(result.synced, "document")}, ${plural(result.folders, "folder")}).`,
  };
}

export interface RunBrowserSyncRefusalsSeedInput {
  readonly database: BrowserDatabaseReopener;
  /** Live sync-mode reader so restoring after the offline write respects mid-run toggles. */
  readonly getConfiguredSyncEnabled?: (() => boolean) | undefined;
  /** When false, skip server-side Trash/Guide fixtures and write local SQLite fixtures only. */
  readonly includeRemote?: boolean | undefined;
  readonly log?: ((message: string) => void) | undefined;
  readonly onProgress?: SeedProgressCallback | undefined;
  readonly sdk: Tearleads;
  readonly signal: AbortSignal;
}

type CapturedSeedScope = ReturnType<typeof captureContinuityScope>;

function isSameRunScope(
  sdk: Tearleads,
  signingFingerprint: string,
  scope: CapturedSeedScope,
): boolean {
  return (
    sdk.identity.signingFingerprint === signingFingerprint &&
    scope.stillCurrent()
  );
}

function assertRunStillActive(
  sdk: Tearleads,
  signingFingerprint: string,
  scope: CapturedSeedScope,
  signal: AbortSignal,
): void {
  throwIfSeedAborted(signal);
  if (sdk.identity.signingFingerprint !== signingFingerprint) {
    throw new Error("The active signing identity changed during seeding.");
  }
  scope.assertCurrent();
}

async function resolveLocalOnlyTarget(
  sdk: Tearleads,
  scope: CapturedSeedScope,
): Promise<ResolvedLocalRefusalTarget> {
  const runtime = sdk.runtime.input();
  const rootId = runtime.auth.rootContainerId ?? sdk.session.containerId;
  const signingPrivateKey = sdk.identity.signingKeyPair?.signingPrivateKey;
  if (!rootId || !signingPrivateKey) {
    throw new Error(
      "Could not resolve the active account's personal root and signing identity.",
    );
  }
  const tree = await openReadyContainerTree(sdk, scope);
  const nodes = tree.getSnapshot().nodes;
  const rootNode = nodes.find((node) => node.id === rootId);
  const organizationId =
    sdk.session.defaultOrganizationId ??
    sdk.session.organizationId ??
    rootNode?.organizationId ??
    null;
  if (!organizationId) {
    throw new Error(
      "Could not resolve the active account's personal organization.",
    );
  }
  const expectedFolderId = deriveSeedUuid(
    signingPrivateKey,
    SYNC_REFUSALS_NAMESPACE,
    `${rootId}/folder/sync-refusals`,
  );
  const existingFolder = nodes.find((node) => node.id === expectedFolderId);
  return {
    organizationId,
    placedInRoot: existingFolder === undefined,
    rootId,
    signingPrivateKey,
    targetFolderId: existingFolder?.id ?? rootId,
  };
}

async function prepareSyncRefusalsTarget(input: {
  readonly includeRemote: boolean;
  readonly log?: ((message: string) => void) | undefined;
  readonly onProgress?: SeedProgressCallback | undefined;
  readonly scope: CapturedSeedScope;
  readonly sdk: Tearleads;
  readonly signal: AbortSignal;
  readonly signingFingerprint: string;
}): Promise<{
  readonly session: SeedSession;
  readonly target: ResolvedLocalRefusalTarget;
}> {
  if (input.includeRemote) {
    const session = createLiveSeedSession({
      log: input.log,
      sdk: input.sdk,
      signal: input.signal,
    });
    const remote = await seedSyncRefusalsOwnerRemote(session, {
      guideText: BROWSER_SYNC_REFUSALS_GUIDE_TEXT,
      onProgress: input.onProgress,
    });
    return {
      session,
      target: {
        organizationId: remote.organizationId,
        placedInRoot: false,
        rootId: remote.rootId,
        signingPrivateKey: remote.signingPrivateKey,
        targetFolderId: remote.syncRefusalsFolderId,
      },
    };
  }
  input.onProgress?.({
    completed: 0,
    step: "Resolving local personal root",
    total: 3,
  });
  const target = await resolveLocalOnlyTarget(input.sdk, input.scope);
  const session: SeedSession = {
    assertNoFailures() {},
    recordExpectedSeedFailure() {},
    sdk: input.sdk,
    signal: input.signal,
    tracer: {
      event: (message) => input.log?.(`Seed: ${message}`),
      span: (_name, work) => work(),
    },
    userId: input.sdk.session.userId ?? input.signingFingerprint,
  };
  return { session, target };
}

async function writeLocalRefusalsOffline(input: {
  readonly getConfiguredSyncEnabled?: (() => boolean) | undefined;
  readonly includeRemote: boolean;
  readonly onProgress?: SeedProgressCallback | undefined;
  readonly scope: CapturedSeedScope;
  readonly sdk: Tearleads;
  readonly session: SeedSession;
  readonly signal: AbortSignal;
  readonly signingFingerprint: string;
  readonly target: ResolvedLocalRefusalTarget;
}): Promise<number> {
  const {
    getConfiguredSyncEnabled,
    includeRemote,
    onProgress,
    scope,
    sdk,
    session,
    signal,
    signingFingerprint,
    target,
  } = input;
  assertRunStillActive(sdk, signingFingerprint, scope, signal);
  const wasSyncEnabled = sdk.session.syncEnabled;
  const previousOrgId = sdk.session.organizationId;
  const switchedOrg = target.organizationId !== previousOrgId;
  const coordinator = getOrCreateDomainSyncCoordinator(
    sdk.runtime.input().state.domainScope,
  );

  onProgress?.({
    completed: includeRemote ? 6 : 1,
    step: "Pausing sync and writing local refusal fixtures",
    total: includeRemote ? 8 : 3,
  });
  sdk.session.setSyncEnabled(false);
  try {
    await coordinator.waitForIdle({ timeoutMs: SYNC_DRAIN_TIMEOUT_MS });
    assertRunStillActive(sdk, signingFingerprint, scope, signal);
    if (switchedOrg) {
      sdk.session.setOrganizationId(target.organizationId);
    }
    const local = await seedSyncRefusalsLocalState(session, {
      includeLocalSyncNotice: true,
      organizationId: target.organizationId,
      rootId: target.rootId,
      signingPrivateKey: target.signingPrivateKey,
      targetFolderId: target.targetFolderId,
    });
    assertRunStillActive(sdk, signingFingerprint, scope, signal);
    return local.fixtureCount;
  } finally {
    if (isSameRunScope(sdk, signingFingerprint, scope)) {
      if (switchedOrg && sdk.session.organizationId === target.organizationId) {
        sdk.session.setOrganizationId(previousOrgId);
      }
      sdk.session.setSyncEnabled(
        getConfiguredSyncEnabled ? getConfiguredSyncEnabled() : wasSyncEnabled,
      );
    }
  }
}

async function refreshViewsAfterLocalRefusals(input: {
  readonly database: BrowserDatabaseReopener;
  readonly includeRemote: boolean;
  readonly onProgress?: SeedProgressCallback | undefined;
  readonly scope: CapturedSeedScope;
  readonly sdk: Tearleads;
  readonly signal: AbortSignal;
  readonly signingFingerprint: string;
}): Promise<void> {
  const {
    database,
    includeRemote,
    onProgress,
    scope,
    sdk,
    signal,
    signingFingerprint,
  } = input;
  assertRunStillActive(sdk, signingFingerprint, scope, signal);
  onProgress?.({
    completed: includeRemote ? 7 : 2,
    step: "Refreshing local views",
    total: includeRemote ? 8 : 3,
  });
  assertRunStillActive(sdk, signingFingerprint, scope, signal);
  if (database.persistenceMode === "opfs-sahpool") {
    database.clearWorker();
    await database.ensureIdentityReady(signingFingerprint);
    return;
  }
  const tree = await openReadyContainerTree(sdk, scope);
  assertRunStillActive(sdk, signingFingerprint, scope, signal);
  await tree.refreshLocalContainers();
}

function formatSyncRefusalsOutcome(
  includeRemote: boolean,
  placedInRoot: boolean,
  localFixtureCount: number,
): BrowserSeedOutcome {
  const remoteLine = includeRemote
    ? "Seeded remote Sync Refusals folder, guide note, and Trash fixtures."
    : placedInRoot
      ? "Skipped remote fixtures; placed local refusal fixtures under the personal root."
      : "Skipped remote fixtures; placed local refusal fixtures under existing Sync Refusals folder.";
  return {
    details: [
      remoteLine,
      `Wrote ${plural(localFixtureCount, "local refusal, notice, and recovery fixture")} directly to SQLite.`,
    ],
    summary: `Seeded sync-refusal fixtures (${plural(localFixtureCount, "local fixture")}).`,
  };
}

export async function runBrowserSyncRefusalsSeed(
  input: RunBrowserSyncRefusalsSeedInput,
): Promise<BrowserSeedOutcome> {
  const { database, getConfiguredSyncEnabled, log, onProgress, sdk, signal } =
    input;
  const includeRemote = input.includeRemote ?? true;
  throwIfSeedAborted(signal);

  const signingFingerprint = sdk.identity.signingFingerprint;
  if (!signingFingerprint) {
    throw new Error("Local identity is not ready for seeding.");
  }
  const scope = captureContinuityScope(sdk);

  const { session, target } = await prepareSyncRefusalsTarget({
    includeRemote,
    log,
    onProgress,
    scope,
    sdk,
    signal,
    signingFingerprint,
  });
  assertRunStillActive(sdk, signingFingerprint, scope, signal);

  const localFixtureCount = await writeLocalRefusalsOffline({
    getConfiguredSyncEnabled,
    includeRemote,
    onProgress,
    scope,
    sdk,
    session,
    signal,
    signingFingerprint,
    target,
  });
  await refreshViewsAfterLocalRefusals({
    database,
    includeRemote,
    onProgress,
    scope,
    sdk,
    signal,
    signingFingerprint,
  });
  throwIfSeedAborted(signal);

  return formatSyncRefusalsOutcome(
    includeRemote,
    target.placedInRoot,
    localFixtureCount,
  );
}
