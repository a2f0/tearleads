import { openReadyContainerTree } from "@tearleads/app-domain/document-types/continuity/contactsContainer";
import {
  type ContinuityAssetReader,
  loadContinuityAssetsFromReader,
} from "@tearleads/app-domain/document-types/continuity/continuityAssets";
import { captureContinuityScope } from "@tearleads/app-domain/document-types/continuity/continuityScope";
import { deriveSeedUuid } from "@tearleads/app-domain/providers/seed/seedAccount";
import {
  type SeedProgressCallback,
  type SeedSession,
  throwIfSeedAborted,
  waitForIdleWithAbort,
} from "@tearleads/app-domain/providers/seed/seedSession";
import { seedSyncRefusalsLocalState } from "@tearleads/app-domain/providers/seed/seedSyncRefusalsLocal";
import {
  buildSyncRefusalsGuideText,
  SYNC_REFUSALS_NAMESPACE,
  seedSyncRefusalsOwnerRemote,
} from "@tearleads/app-domain/providers/seed/seedSyncRefusalsRemote";
import {
  getOrCreateDomainSyncCoordinator,
  type Tearleads,
} from "@tearleads/client-sdk";
import { getOrCreatePendingWriteQueueStore } from "../../stores/sync-queues/syncQueueStores";
import { createContinuityAssetFetcher } from "./continuityAssetFetcher";
import { createLiveSeedSession } from "./liveSeedSession";
import { seedContinuityOwner } from "./seedContinuityOwner";
import type { SeedRunTraceEmitter } from "./seedRunTrace";

const SYNC_DRAIN_TIMEOUT_MS = 30_000;

const BROWSER_SYNC_REFUSALS_GUIDE_TEXT = buildSyncRefusalsGuideText({
  includeForeignReadOnlyShare: false,
  includeLocalSyncNotice: true,
  introLines: [
    "This workspace was seeded in the browser so you can inspect every sync",
    "refusal, Trash, and Recovery surface:",
  ],
  localHeading:
    "2. Local refusal, notice, and recovery fixtures (inert online):",
});

export interface BrowserSeedOutcome {
  readonly details: readonly string[];
  readonly summary: string;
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
  readonly trace?: SeedRunTraceEmitter | undefined;
}

export async function runBrowserContinuitySeed(
  input: RunBrowserContinuitySeedInput,
): Promise<BrowserSeedOutcome> {
  const { log, onProgress, sdk, signal, trace } = input;
  throwIfSeedAborted(signal);
  onProgress?.({ step: "Downloading and verifying Continuity dataset" });
  const reader =
    input.assetReader ??
    createContinuityAssetFetcher(input.continuityAssetsUrl, signal);
  const assets = await loadContinuityAssetsFromReader(reader);
  throwIfSeedAborted(signal);
  trace?.phase("assets-loaded");

  const session = createLiveSeedSession({
    log,
    onExpectedFailure: trace?.expectedFailure,
    sdk,
    signal,
  });
  const result = await seedContinuityOwner(session, {
    assets,
    onPhase: trace?.phase,
    onProgress,
    shareFoldersWithUserId: input.shareFoldersWithUserId,
  });
  throwIfSeedAborted(signal);
  trace?.summary({
    folders: result.folders,
    kind: "continuity",
    left: result.left,
    purged: result.purged,
    shared: result.sharedFolders,
    synced: result.synced,
  });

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
  if (result.admittedPeerToMembers) {
    const peerName = input.peerLabel ?? "peer";
    details.push(`Added ${peerName} to this workspace's Members group.`);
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
  /** Live sync-mode reader so restoring after the offline write respects mid-run toggles. */
  readonly getConfiguredSyncEnabled?: (() => boolean) | undefined;
  /** When false, skip server-side Trash/Guide fixtures and write local SQLite fixtures only. */
  readonly includeRemote?: boolean | undefined;
  readonly log?: ((message: string) => void) | undefined;
  readonly onProgress?: SeedProgressCallback | undefined;
  readonly sdk: Tearleads;
  readonly signal: AbortSignal;
  readonly trace?: SeedRunTraceEmitter | undefined;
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
  const defaultOrgId = sdk.session.defaultOrganizationId;
  const activeOrgId = sdk.session.organizationId;
  if (defaultOrgId && activeOrgId && activeOrgId !== defaultOrgId) {
    throw new Error(
      "Switch back to your personal organization before seeding.",
    );
  }
  const tree = await openReadyContainerTree(sdk, scope);
  const nodes = tree.getSnapshot().nodes;
  const rootNode = nodes.find((node) => node.id === rootId);
  const organizationId =
    defaultOrgId ?? activeOrgId ?? rootNode?.organizationId ?? null;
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
  readonly trace?: SeedRunTraceEmitter | undefined;
}): Promise<{
  readonly session: SeedSession;
  readonly target: ResolvedLocalRefusalTarget;
}> {
  if (input.includeRemote) {
    const session = createLiveSeedSession({
      log: input.log,
      onExpectedFailure: input.trace?.expectedFailure,
      sdk: input.sdk,
      signal: input.signal,
    });
    const remote = await seedSyncRefusalsOwnerRemote(session, {
      guideText: BROWSER_SYNC_REFUSALS_GUIDE_TEXT,
      onProgress: input.onProgress,
      progressTotal: 8,
    });
    input.trace?.phase("remote-fixtures-done");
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
  input.trace?.phase("account-ready");
  const session: SeedSession = {
    assertNoFailures() {},
    recordExpectedSeedFailure() {},
    sdk: input.sdk,
    signal: input.signal,
    tracer: {
      event: (message) => input.log?.(`Seed: ${message}`),
      span: (_name, work) => work(),
    },
    userId: input.sdk.session.userId ?? undefined,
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
  // Remote and signed-in local-only runs require personal org to already be
  // active; `switchedOrg` only triggers for unsigned local-only sessions where
  // `organizationId` is null and the org ID was read from the local root node.
  const switchedOrg = target.organizationId !== previousOrgId;
  const coordinator = getOrCreateDomainSyncCoordinator(
    sdk.runtime.input().state.domainScope,
  );

  onProgress?.({
    completed: includeRemote ? 6 : 1,
    step: "Pausing sync and writing local refusal fixtures",
    total: includeRemote ? 8 : 3,
  });
  // Pause SDK replication transiently without changing SyncModeProvider's
  // persisted user preference so a mid-run reload never strands the user in
  // local-only mode.
  sdk.session.setSyncEnabled(false);
  try {
    await waitForIdleWithAbort(
      (options) => coordinator.waitForIdle(options),
      SYNC_DRAIN_TIMEOUT_MS,
      signal,
    );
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
    if (
      isSameRunScope(sdk, signingFingerprint, scope) &&
      switchedOrg &&
      sdk.session.organizationId === target.organizationId
    ) {
      sdk.session.setOrganizationId(previousOrgId);
    }
    // Sync mode is a pane-wide preference mirrored onto the SDK only when it
    // changes; always restore it so a mid-run scope or identity transition
    // never leaves the pane stuck offline.
    sdk.session.setSyncEnabled(
      getConfiguredSyncEnabled ? getConfiguredSyncEnabled() : wasSyncEnabled,
    );
  }
}

async function refreshViewsAfterLocalRefusals(input: {
  readonly includeRemote: boolean;
  readonly onProgress?: SeedProgressCallback | undefined;
  readonly scope: CapturedSeedScope;
  readonly sdk: Tearleads;
  readonly signal: AbortSignal;
  readonly signingFingerprint: string;
}): Promise<void> {
  const { includeRemote, onProgress, scope, sdk, signal, signingFingerprint } =
    input;
  assertRunStillActive(sdk, signingFingerprint, scope, signal);
  onProgress?.({
    completed: includeRemote ? 7 : 2,
    step: "Refreshing local views",
    total: includeRemote ? 8 : 3,
  });
  const tree = await openReadyContainerTree(sdk, scope);
  assertRunStillActive(sdk, signingFingerprint, scope, signal);
  await tree.refreshLocalContainers();
  assertRunStillActive(sdk, signingFingerprint, scope, signal);
  getOrCreatePendingWriteQueueStore(
    sdk.runtime.input().state.domainScope,
  ).readNow();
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
  const { getConfiguredSyncEnabled, log, onProgress, sdk, signal, trace } =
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
    trace,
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
  trace?.phase("local-fixtures-done");
  trace?.phase("refreshing");
  await refreshViewsAfterLocalRefusals({
    includeRemote,
    onProgress,
    scope,
    sdk,
    signal,
    signingFingerprint,
  });
  throwIfSeedAborted(signal);
  trace?.summary({
    fixtures: localFixtureCount,
    kind: "sync-refusals",
    remote: includeRemote,
  });

  return formatSyncRefusalsOutcome(
    includeRemote,
    target.placedInRoot,
    localFixtureCount,
  );
}
