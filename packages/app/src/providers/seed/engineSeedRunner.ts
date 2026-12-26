import {
  type ContinuityAssetReader,
  loadContinuityAssetsFromReader,
  type SeedSpec,
} from "@tearleads/app-domain/document-types/continuity/continuityAssets";
import { deriveSeedUuid } from "@tearleads/app-domain/providers/seed/seedAccount";
import {
  type SeedProgressCallback,
  throwIfSeedAborted,
} from "@tearleads/app-domain/providers/seed/seedSession";
import { SYNC_REFUSALS_NAMESPACE } from "@tearleads/app-domain/providers/seed/syncRefusalsConstants";
import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import { resolveCanonicalApiOrigin } from "@tearleads/client-sdk/engine-workflows";
import { bytesToBase64 } from "@tearleads/encoding";
import { type BrowserSeedOutcome, plural } from "./browserSeedOutcome";
import { createContinuityAssetFetcher } from "./continuityAssetFetcher";
import { seedLocalContinuityFavorites } from "./seedContinuityFavorites";
import type { SeedRunTraceEmitter } from "./seedRunTrace";

function encodeSecretBytesZeroizingCopy(secret: Uint8Array): string {
  const copy = secret.slice();
  try {
    return bytesToBase64(copy);
  } finally {
    copy.fill(0);
  }
}

async function resolveEngineSeedScope(
  engineClient: EngineClient,
  sdk: Tearleads,
): Promise<{
  readonly epoch1UserEncryptionSecretKeyBase64: string | null;
  readonly organizationId: string;
  readonly rootId: string;
  readonly signingPrivateKey: Uint8Array;
  readonly signingPrivateKeyBase64: string;
  readonly writerUserId: string;
}> {
  const runtime = sdk.runtime.input();
  const signingPrivateKey = sdk.identity.signingKeyPair?.signingPrivateKey;
  if (!signingPrivateKey) {
    throw new Error("Local signing identity is not ready for seeding.");
  }
  const defaultOrgId = sdk.session.defaultOrganizationId;
  const activeOrgId = sdk.session.organizationId;
  if (defaultOrgId && activeOrgId && activeOrgId !== defaultOrgId) {
    throw new Error(
      "Switch back to your personal organization before seeding.",
    );
  }
  const containersRes = await engineClient.dispatch({
    method: "listContainers",
  });
  const containers =
    containersRes.kind === "containers" ? containersRes.containers : [];
  // No other root is tried: seeded documents go where the user's own would.
  const documentRootId = sdk.session.documentContainerId;
  const rootNode = containers.find((c) => c.id === documentRootId);
  const rootId = rootNode?.id ?? null;
  const organizationId =
    defaultOrgId ?? activeOrgId ?? rootNode?.organizationId ?? null;
  if (!rootId || !organizationId) {
    throw new Error(
      "Could not resolve the active account's personal organization and root folder.",
    );
  }
  const writerUserId =
    sdk.session.userId ?? sdk.identity.signingFingerprint ?? null;
  if (!writerUserId) {
    throw new Error(
      "Cannot seed Continuity fixtures without an initialized identity.",
    );
  }
  // `userEncryptionSecretKeys` is ordered newest-first (`deriveUserEncryptionSecretKeys`),
  // so `.at(-1)` is always epoch 1. Never pass `sdk.identity.encapsulationKeyPair.secretKey`
  // (the root recovery key): when absent here, Rust resolves epoch-1 from an
  // `Enrolled` `user_device_enrollments` row (or falls back to v1 when signed out).
  const epoch1EncSecret =
    runtime.crypto.userEncryptionSecretKeys?.at(-1) ?? null;
  return {
    epoch1UserEncryptionSecretKeyBase64: epoch1EncSecret
      ? encodeSecretBytesZeroizingCopy(epoch1EncSecret)
      : null,
    organizationId,
    rootId,
    signingPrivateKey,
    signingPrivateKeyBase64: encodeSecretBytesZeroizingCopy(signingPrivateKey),
    writerUserId,
  };
}

/**
 * Loads and verifies Continuity dataset assets via `loadContinuityAssetsFromReader`
 * while capturing the canonical base64 map expected by Rust `seedLocalContinuity`
 * and `seedVerifyLocal`.
 */
async function loadRawContinuityAssetsForEngine(
  reader: ContinuityAssetReader,
  signal: AbortSignal,
): Promise<{
  readonly datasetSha256: string;
  readonly rawAssets: Readonly<Record<string, string>>;
  readonly spec: SeedSpec;
}> {
  const rawAssets: Record<string, string> = {};
  const capturingReader: ContinuityAssetReader = async (relativePath) => {
    throwIfSeedAborted(signal);
    const bytes = await reader(relativePath);
    rawAssets[relativePath] = bytesToBase64(bytes);
    return bytes;
  };
  const loaded = await loadContinuityAssetsFromReader(capturingReader);
  return {
    datasetSha256: loaded.datasetSha256,
    rawAssets,
    spec: loaded.spec,
  };
}

export interface RunEngineContinuitySeedInput {
  readonly apiBaseUrl?: string | undefined;
  readonly assetReader?: ContinuityAssetReader | undefined;
  readonly continuityAssetsUrl: string;
  readonly engineClient: EngineClient;
  readonly log?: ((message: string) => void) | undefined;
  readonly onProgress?: SeedProgressCallback | undefined;
  readonly sdk: Tearleads;
  readonly signal: AbortSignal;
  readonly trace?: SeedRunTraceEmitter | undefined;
}

function buildEngineContinuityOutcome(input: {
  readonly documentsVerified: number;
  readonly foldersVerified: number;
  readonly seeded: {
    readonly attachmentsWritten: number;
    readonly documentsCreated: number;
    readonly documentsSkippedExisting: number;
    readonly documentsSkippedPurged: number;
    readonly fileAdditionsApplied: number;
    readonly foldersCreated: number;
    readonly foldersExisting: number;
    readonly foldersLeft: number;
    readonly noteAdditionsApplied: number;
  };
  readonly trace?: SeedRunTraceEmitter | undefined;
}): BrowserSeedOutcome {
  const { documentsVerified, foldersVerified, seeded, trace } = input;
  const totalDocs = seeded.documentsCreated + seeded.documentsSkippedExisting;
  const totalFolders = seeded.foldersCreated + seeded.foldersExisting;
  trace?.summary({
    additions: seeded.noteAdditionsApplied + seeded.fileAdditionsApplied,
    folders: totalFolders,
    kind: "continuity",
    left: seeded.foldersLeft,
    members: 0,
    purged: seeded.documentsSkippedPurged,
    shared: 0,
    synced: totalDocs,
  });
  const details: string[] = [
    `Seeded ${plural(totalDocs, "document")} and ${plural(seeded.attachmentsWritten, "attachment")} into the local Rust engine.`,
    `Verified ${plural(documentsVerified, "document")} across ${plural(foldersVerified, "folder")}.`,
  ];
  if (seeded.documentsSkippedPurged > 0) {
    details.push(
      `Skipped ${plural(seeded.documentsSkippedPurged, "permanently deleted document")}.`,
    );
  }
  return {
    details,
    summary: `Seeded Continuity dataset (${plural(totalDocs, "document")}, ${plural(totalFolders, "folder")}).`,
  };
}

/**
 * Matches `continuityContactsDefinition`: once signed in, never silently seed
 * Contacts on the pre-enrollment v1 slot when device enrollment is missing,
 * pending, or has no epoch-1 key.
 */
async function assertSignedInEpoch1KeyAvailable(input: {
  readonly engineClient: EngineClient;
  readonly hasExplicitEpoch1Key: boolean;
  readonly identityTrustDomain: string | null;
  readonly isAuthenticated: boolean;
  readonly writerUserId: string;
}): Promise<void> {
  if (!input.isAuthenticated || input.hasExplicitEpoch1Key) return;
  const enrollmentRes = input.identityTrustDomain
    ? await input.engineClient.dispatch({
        identityTrustDomain: input.identityTrustDomain,
        method: "getDeviceEnrollment",
        userId: input.writerUserId,
      })
    : null;
  const hasEnrolledEpoch1Slot =
    enrollmentRes?.kind === "deviceEnrollment" &&
    enrollmentRes.enrollment?.status === "enrolled" &&
    typeof enrollmentRes.enrollment.contactsSystemSlotV2 === "string";
  if (!hasEnrolledEpoch1Slot) {
    throw new Error(
      "Continuity seeding requires an enrolled device epoch-1 user encryption key once signed in.",
    );
  }
}

export async function runEngineContinuitySeed(
  input: RunEngineContinuitySeedInput,
): Promise<BrowserSeedOutcome> {
  const { engineClient, onProgress, sdk, signal, trace } = input;
  throwIfSeedAborted(signal);
  onProgress?.({
    completed: 0,
    step: "Downloading and verifying Continuity dataset",
    total: 3,
  });
  const reader =
    input.assetReader ??
    createContinuityAssetFetcher(input.continuityAssetsUrl, signal);
  const loadedAssets = await loadRawContinuityAssetsForEngine(reader, signal);
  throwIfSeedAborted(signal);
  trace?.phase("assets-loaded");

  const scope = await resolveEngineSeedScope(engineClient, sdk);
  throwIfSeedAborted(signal);
  trace?.phase("account-ready");

  const identityTrustDomain = input.apiBaseUrl
    ? resolveCanonicalApiOrigin(input.apiBaseUrl)
    : null;
  await assertSignedInEpoch1KeyAvailable({
    engineClient,
    hasExplicitEpoch1Key: Boolean(scope.epoch1UserEncryptionSecretKeyBase64),
    identityTrustDomain,
    isAuthenticated: sdk.session.isAuthenticated,
    writerUserId: scope.writerUserId,
  });
  throwIfSeedAborted(signal);
  const sharedSeedParams = {
    assets: loadedAssets.rawAssets,
    ...(scope.epoch1UserEncryptionSecretKeyBase64
      ? {
          epoch1UserEncryptionSecretKeyBase64:
            scope.epoch1UserEncryptionSecretKeyBase64,
        }
      : {}),
    ...(identityTrustDomain ? { identityTrustDomain } : {}),
    rootId: scope.rootId,
    signingPrivateKeyBase64: scope.signingPrivateKeyBase64,
    writerUserId: scope.writerUserId,
  };
  onProgress?.({
    completed: 1,
    step: "Seeding Continuity dataset into Rust engine",
    total: 3,
  });
  const seededRes = await engineClient.dispatch({
    method: "seedLocalContinuity",
    params: { ...sharedSeedParams, organizationId: scope.organizationId },
  });
  if (seededRes.kind !== "localContinuitySeeded") {
    throw new Error("Rust engine did not complete local Continuity seeding.");
  }
  throwIfSeedAborted(signal);
  trace?.phase("folders-done");

  onProgress?.({
    completed: 2,
    step: "Verifying seeded Continuity dataset",
    total: 3,
  });
  const verifiedRes = await engineClient.dispatch({
    method: "seedVerifyLocal",
    params: sharedSeedParams,
  });
  if (
    verifiedRes.kind !== "localSeedVerified" ||
    !verifiedRes.result.verified
  ) {
    throw new Error("Local Continuity seed verification failed.");
  }
  throwIfSeedAborted(signal);
  await maybeSeedContinuityFavorites(sdk, scope, loadedAssets, signal);
  throwIfSeedAborted(signal);

  if (sdk.session.isAuthenticated && sdk.session.syncEnabled) {
    await engineClient.dispatch({ method: "syncNow" }).catch(() => undefined);
  }
  onProgress?.({ completed: 3, step: "Finalizing", total: 3 });
  return buildEngineContinuityOutcome({
    documentsVerified: verifiedRes.result.documentsVerified,
    foldersVerified: verifiedRes.result.foldersVerified,
    seeded: seededRes.result,
    trace,
  });
}

async function maybeSeedContinuityFavorites(
  sdk: Tearleads,
  scope: {
    readonly rootId: string;
    readonly signingPrivateKey: Uint8Array;
  },
  loadedAssets: {
    readonly datasetSha256: string;
    readonly spec: Parameters<typeof seedLocalContinuityFavorites>[0]["spec"];
  },
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!sdk.identity.signingFingerprint) return;
  await seedLocalContinuityFavorites({
    datasetSha256: loadedAssets.datasetSha256,
    rootId: scope.rootId,
    signal,
    signingFingerprint: sdk.identity.signingFingerprint,
    signingPrivateKey: scope.signingPrivateKey,
    spec: loadedAssets.spec,
  });
}

export interface RunEngineSyncRefusalsSeedInput {
  readonly engineClient: EngineClient;
  readonly log?: ((message: string) => void) | undefined;
  readonly onProgress?: SeedProgressCallback | undefined;
  readonly sdk: Tearleads;
  readonly signal: AbortSignal;
  readonly trace?: SeedRunTraceEmitter | undefined;
}

export async function runEngineSyncRefusalsSeed(
  input: RunEngineSyncRefusalsSeedInput,
): Promise<BrowserSeedOutcome> {
  const { engineClient, onProgress, sdk, signal, trace } = input;
  throwIfSeedAborted(signal);
  onProgress?.({
    completed: 0,
    step: "Resolving local personal root",
    total: 2,
  });
  const scope = await resolveEngineSeedScope(engineClient, sdk);
  throwIfSeedAborted(signal);
  trace?.phase("account-ready");

  const expectedFolderId = await deriveSeedUuid(
    scope.signingPrivateKey,
    SYNC_REFUSALS_NAMESPACE,
    `${scope.rootId}/folder/sync-refusals`,
  );
  const containersRes = await engineClient.dispatch({
    method: "listContainers",
  });
  const containers =
    containersRes.kind === "containers" ? containersRes.containers : [];
  const existingFolder = containers.find((c) => c.id === expectedFolderId);
  const targetFolderId = existingFolder?.id ?? scope.rootId;

  onProgress?.({
    completed: 1,
    step: "Writing local sync-refusal fixtures via Rust engine",
    total: 2,
  });
  const seededRes = await engineClient.dispatch({
    method: "seedLocalSyncRefusals",
    params: {
      includeLocalSyncNotice: true,
      organizationId: scope.organizationId,
      rootId: scope.rootId,
      signingPrivateKeyBase64: scope.signingPrivateKeyBase64,
      targetFolderId,
    },
  });
  if (seededRes.kind !== "localSyncRefusalsSeeded") {
    throw new Error("Rust engine did not complete sync-refusals seeding.");
  }
  const result = seededRes.result;
  throwIfSeedAborted(signal);
  trace?.phase("local-fixtures-done");
  trace?.summary({
    collaborator: false,
    fixtures: result.fixtureCount,
    kind: "sync-refusals",
    remote: false,
  });
  onProgress?.({ completed: 2, step: "Finalizing", total: 2 });

  const placementLine = existingFolder
    ? "Placed local refusal fixtures under existing Sync Refusals folder."
    : "Placed local refusal fixtures under the personal root.";
  return {
    details: [
      placementLine,
      `Wrote ${plural(result.fixtureCount, "local refusal, notice, and recovery fixture")} into the Rust engine.`,
    ],
    summary: `Seeded sync-refusal fixtures (${plural(result.fixtureCount, "local fixture")}).`,
  };
}
