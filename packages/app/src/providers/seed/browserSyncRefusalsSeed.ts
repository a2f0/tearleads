import { openReadyContainerTree } from "@tearleads/app-domain/document-types/continuity/contactsContainer";
import { captureContinuityScope } from "@tearleads/app-domain/document-types/continuity/continuityScope";
import { deriveSeedUuid } from "@tearleads/app-domain/providers/seed/seedAccount";
import type { SeedAccountHost } from "@tearleads/app-domain/providers/seed/seedAccountHost";
import {
  type SeedProgressCallback,
  type SeedSession,
  throwIfSeedAborted,
  waitForIdleWithAbort,
} from "@tearleads/app-domain/providers/seed/seedSession";
import { seedSyncRefusalsRemote } from "@tearleads/app-domain/providers/seed/seedSyncRefusalsCollaborator";
import { seedSyncRefusalsLocalState } from "@tearleads/app-domain/providers/seed/seedSyncRefusalsLocal";
import {
  buildSyncRefusalsGuideText,
  SYNC_REFUSALS_NAMESPACE,
  seedSyncRefusalsOwnerRemote,
} from "@tearleads/app-domain/providers/seed/seedSyncRefusalsRemote";
import {
  type EngineClient,
  getOrCreateDomainSyncCoordinator,
  type Tearleads,
} from "@tearleads/client-sdk";
import { getOrCreatePendingWriteQueueStore } from "../../stores/sync-queues/syncQueueStores";
import { type BrowserSeedOutcome, plural } from "./browserSeedOutcome";
import { runEngineSyncRefusalsSeed } from "./engineSeedRunner";
import { createLiveSeedSession } from "./liveSeedSession";
import type { SeedRunTraceEmitter } from "./seedRunTrace";

const SYNC_DRAIN_TIMEOUT_MS = 30_000;
/** Steps the owner's remote fixtures report, before any collaborator share. */
const OWNER_REMOTE_STEPS = 6;
/** Steps after the remote fixtures: the offline local write and the refresh. */
const LOCAL_STEPS = 2;

function browserSyncRefusalsGuideText(
  includeForeignReadOnlyShare: boolean,
): string {
  return buildSyncRefusalsGuideText({
    includeForeignReadOnlyShare,
    includeLocalSyncNotice: true,
    introLines: [
      "This workspace was seeded in the browser so you can inspect every sync",
      `refusal, Trash, ${includeForeignReadOnlyShare ? "read-only, " : ""}and Recovery surface:`,
    ],
    localHeading:
      "2. Local refusal, notice, and recovery fixtures (inert online):",
  });
}

interface ResolvedLocalRefusalTarget {
  readonly organizationId: string;
  readonly placedInRoot: boolean;
  readonly rootId: string;
  readonly signingPrivateKey: Uint8Array;
  readonly targetFolderId: string;
}

/** The step a run's offline local write reports, and the run's total. */
interface RefusalSteps {
  readonly total: number;
  readonly writeAt: number;
}

/**
 * A local-only run resolves its root in one step; a remote run reports the
 * owner's fixtures and, with a collaborator, its share. Both then write
 * offline and refresh.
 */
function refusalSteps(
  includeRemote: boolean,
  includeCollaborator: boolean,
): RefusalSteps {
  const writeAt = includeRemote
    ? OWNER_REMOTE_STEPS + (includeCollaborator ? 1 : 0)
    : 1;
  return { total: writeAt + LOCAL_STEPS, writeAt };
}

export interface RunBrowserSyncRefusalsSeedInput {
  /** When non-null, writes local refusal fixtures through the Rust engine (`seedLocalSyncRefusals`). */
  readonly engineClient?: EngineClient | null | undefined;
  /** Live sync-mode reader so restoring after the offline write respects mid-run toggles. */
  readonly getConfiguredSyncEnabled?: (() => boolean) | undefined;
  /**
   * The derived read-only collaborator's account. With it, a remote run also
   * has that account share its Read-Only Shared Refusals folder read-only.
   */
  readonly collaboratorAccounts?: SeedAccountHost | null | undefined;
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
  signal: AbortSignal,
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
  const tree = await openReadyContainerTree(sdk, scope, signal);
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

async function seedRemoteRefusals(
  session: SeedSession,
  input: {
    readonly collaboratorAccounts: SeedAccountHost | null;
    readonly onProgress?: SeedProgressCallback | undefined;
    readonly steps: RefusalSteps;
  },
) {
  const { collaboratorAccounts, onProgress, steps } = input;
  const guideText = browserSyncRefusalsGuideText(collaboratorAccounts !== null);
  if (!collaboratorAccounts) {
    return seedSyncRefusalsOwnerRemote(session, {
      guideText,
      onProgress,
      progressTotal: steps.total,
    });
  }
  return seedSyncRefusalsRemote(session, {
    accounts: collaboratorAccounts,
    guideText,
    onProgress,
    progressTotal: steps.total,
  });
}

async function prepareSyncRefusalsTarget(input: {
  readonly collaboratorAccounts: SeedAccountHost | null;
  readonly includeRemote: boolean;
  readonly log?: ((message: string) => void) | undefined;
  readonly onProgress?: SeedProgressCallback | undefined;
  readonly scope: CapturedSeedScope;
  readonly sdk: Tearleads;
  readonly signal: AbortSignal;
  readonly signingFingerprint: string;
  readonly steps: RefusalSteps;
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
    const remote = await seedRemoteRefusals(session, input);
    if (input.collaboratorAccounts) input.trace?.phase("collaborator-done");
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
    total: input.steps.total,
  });
  const target = await resolveLocalOnlyTarget(
    input.sdk,
    input.scope,
    input.signal,
  );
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
  readonly onProgress?: SeedProgressCallback | undefined;
  readonly scope: CapturedSeedScope;
  readonly sdk: Tearleads;
  readonly session: SeedSession;
  readonly signal: AbortSignal;
  readonly signingFingerprint: string;
  readonly steps: RefusalSteps;
  readonly target: ResolvedLocalRefusalTarget;
}): Promise<number> {
  const {
    getConfiguredSyncEnabled,
    onProgress,
    scope,
    sdk,
    session,
    signal,
    signingFingerprint,
    steps,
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
    completed: steps.writeAt,
    step: "Pausing sync and writing local refusal fixtures",
    total: steps.total,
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
  readonly onProgress?: SeedProgressCallback | undefined;
  readonly scope: CapturedSeedScope;
  readonly sdk: Tearleads;
  readonly signal: AbortSignal;
  readonly signingFingerprint: string;
  readonly steps: RefusalSteps;
}): Promise<void> {
  const { onProgress, scope, sdk, signal, signingFingerprint, steps } = input;
  assertRunStillActive(sdk, signingFingerprint, scope, signal);
  onProgress?.({
    completed: steps.writeAt + 1,
    step: "Refreshing local views",
    total: steps.total,
  });
  const tree = await openReadyContainerTree(sdk, scope, signal);
  assertRunStillActive(sdk, signingFingerprint, scope, signal);
  await tree.refreshLocalContainers();
  assertRunStillActive(sdk, signingFingerprint, scope, signal);
  getOrCreatePendingWriteQueueStore(
    sdk.runtime.input().state.domainScope,
  ).readNow();
}

function formatSyncRefusalsOutcome(
  includeRemote: boolean,
  includeCollaborator: boolean,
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
      ...(includeCollaborator
        ? [
            "A derived collaborator account shared Read-Only Shared Refusals with you read-only.",
          ]
        : []),
      `Wrote ${plural(localFixtureCount, "local refusal, notice, and recovery fixture")} directly to SQLite.`,
    ],
    summary: `Seeded sync-refusal fixtures (${plural(localFixtureCount, "local fixture")}).`,
  };
}

export async function runBrowserSyncRefusalsSeed(
  input: RunBrowserSyncRefusalsSeedInput,
): Promise<BrowserSeedOutcome> {
  if (input.engineClient) {
    const includeRemote = input.includeRemote ?? true;
    if (includeRemote || input.collaboratorAccounts) {
      throw new Error(
        "Remote and collaborator sync-refusal seeding are not yet supported on the Rust engine path; run local-only sync refusals instead.",
      );
    }
    return runEngineSyncRefusalsSeed({
      engineClient: input.engineClient,
      log: input.log,
      onProgress: input.onProgress,
      sdk: input.sdk,
      signal: input.signal,
      trace: input.trace,
    });
  }
  const { getConfiguredSyncEnabled, log, onProgress, sdk, signal, trace } =
    input;
  const includeRemote = input.includeRemote ?? true;
  // A collaborator shares from the server, so only a remote run has one.
  const collaboratorAccounts = includeRemote
    ? (input.collaboratorAccounts ?? null)
    : null;
  const steps = refusalSteps(includeRemote, collaboratorAccounts !== null);
  throwIfSeedAborted(signal);

  const signingFingerprint = sdk.identity.signingFingerprint;
  if (!signingFingerprint) {
    throw new Error("Local identity is not ready for seeding.");
  }
  const scope = captureContinuityScope(sdk);

  const { session, target } = await prepareSyncRefusalsTarget({
    collaboratorAccounts,
    includeRemote,
    log,
    onProgress,
    scope,
    sdk,
    signal,
    signingFingerprint,
    steps,
    trace,
  });
  assertRunStillActive(sdk, signingFingerprint, scope, signal);

  const localFixtureCount = await writeLocalRefusalsOffline({
    getConfiguredSyncEnabled,
    onProgress,
    scope,
    sdk,
    session,
    signal,
    signingFingerprint,
    steps,
    target,
  });
  trace?.phase("local-fixtures-done");
  trace?.phase("refreshing");
  await refreshViewsAfterLocalRefusals({
    onProgress,
    scope,
    sdk,
    signal,
    signingFingerprint,
    steps,
  });
  throwIfSeedAborted(signal);
  trace?.summary({
    collaborator: collaboratorAccounts !== null,
    fixtures: localFixtureCount,
    kind: "sync-refusals",
    remote: includeRemote,
  });

  return formatSyncRefusalsOutcome(
    includeRemote,
    collaboratorAccounts !== null,
    target.placedInRoot,
    localFixtureCount,
  );
}
