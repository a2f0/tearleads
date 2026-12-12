import {
  type ContainerNode,
  createDocumentHeadLinkSetLoader,
  deriveStableDocumentId,
  getOrCreateDomainSyncCoordinator,
} from "@tearleads/client-sdk";
import { openReadyContainerTree } from "../../document-types/continuity/contactsContainer";
import { captureContinuityScope } from "../../document-types/continuity/continuityScope";
import { PROVISIONED_SYSTEM_CONTAINER_SPECS } from "../../host/provisionedSystemContainers";
import { waitForFoldersSynced } from "./folderSync";
import { loadFolderTree, uniqueFolderName } from "./folderTree";
import {
  deriveSeedLocalId,
  deriveSeedUuid,
  resolveSeedAccount,
} from "./seedAccount";
import {
  type SeedProgressCallback,
  type SeedSession,
  throwIfSeedAborted,
  waitForIdleWithAbort,
} from "./seedSession";

export const SYNC_REFUSALS_NAMESPACE = "tearleads.sync-refusals";
const SYNC_REFUSALS_FOLDER_NAME = "Sync Refusals";
const TRASHED_FOLDER_NAME = "Trashed Refusal Folder";
const CREATE_FOLDER_ENDPOINT = "POST /containers/with-metadata-document";
const SYNC_IDLE_TIMEOUT_MS = 60_000;

const SYNC_REFUSALS_GUIDE_FOLDER_DETAILS = [
  "   - Sync Refusals folder: three refused document moves (move_access_denied,",
  "     move_partially_applied, destination_deleted), empty discardable",
  "     Blocked Folder: Foreign Parent (foreign_container_create), and held",
  "     Blocked Folder: Path Too Deep (path_too_deep) containing write_access_denied,",
  "     two_factor_required, request_too_large, rekey_attempts_exhausted, and",
  "     incoming_update_quarantined (2 voided updates + 1 peer preemption).",
] as const;

export function buildSyncRefusalsGuideText(options: {
  readonly includeForeignReadOnlyShare: boolean;
  readonly includeLocalSyncNotice: boolean;
  readonly introLines: readonly string[];
  readonly localHeading: string;
  readonly footerLines?: readonly string[] | undefined;
}): string {
  const remoteLines = [
    "1. Live remote fixtures (survive full online sync):",
    "   - Trash: Trashed Refusal Note and Trashed Refusal Folder -> Archived Trashed Note.",
    ...(options.includeForeignReadOnlyShare
      ? [
          "   - Foreign read-only share: Read-Only Shared Refusals -> Read-Only Shared Spec.",
        ]
      : []),
  ];
  const recoverySummary = options.includeLocalSyncNotice
    ? "     detached pending folder move, remotely_purged with preserved offline edits,\n     and a device-local container_move_reverted notice."
    : "     detached pending folder move, and remotely_purged with preserved offline edits.";
  return [
    "Sync Refusals Guide",
    "",
    ...options.introLines,
    "",
    ...remoteLines,
    "",
    options.localHeading,
    "   - Recovery: Active-org orphan, detached-org orphan, detached retained folder,",
    recoverySummary,
    ...SYNC_REFUSALS_GUIDE_FOLDER_DETAILS,
    ...(options.footerLines ? ["", ...options.footerLines] : []),
  ].join("\n");
}

const DEFAULT_SYNC_REFUSALS_GUIDE_TEXT = buildSyncRefusalsGuideText({
  footerLines: [
    "Note: local_sync_notices is device-local and omitted from .tbu backups.",
    "To observe a live notice banner, move a deeply nested folder past the depth",
    "limit while online.",
  ],
  includeForeignReadOnlyShare: true,
  includeLocalSyncNotice: false,
  introLines: [
    "This workspace was seeded with scripts/dev/seedSyncRefusals.sh so you can",
    "inspect every sync refusal, Trash, read-only, and Recovery surface:",
  ],
  localHeading:
    "2. Local refusal & recovery fixtures (restored from the .tbu archive; stay inert online):",
});

export interface SeedSyncRefusalsOwnerRemoteInput {
  readonly guideText?: string | undefined;
  readonly onProgress?: SeedProgressCallback | undefined;
  readonly organizationId?: string | undefined;
  /** Override total step count when remote seeding is part of a larger run. */
  readonly progressTotal?: number | undefined;
}

export interface SeedSyncRefusalsOwnerRemoteResult {
  readonly organizationId: string;
  readonly rootId: string;
  readonly signingPrivateKey: Uint8Array;
  readonly syncRefusalsFolderId: string;
  readonly trashContainerId: string;
  readonly trashedFolderId: string;
  readonly trashedNoteDocumentId: string;
}

function findTrashContainerId(
  nodes: readonly ContainerNode[],
  rootId: string,
  organizationId: string,
): string {
  const trashSpec = PROVISIONED_SYSTEM_CONTAINER_SPECS.find(
    (spec) => spec.name === "Trash",
  );
  const trash = nodes.find(
    (node) =>
      node.parentId === rootId &&
      node.organizationId === organizationId &&
      node.systemSlot !== null &&
      (trashSpec
        ? node.name === trashSpec.name && node.icon === trashSpec.icon
        : node.name === "Trash"),
  );
  if (!trash) {
    throw new Error("Could not find the personal organization's Trash folder.");
  }
  return trash.id;
}

export async function ensureSeedFolder(
  session: SeedSession,
  input: {
    readonly defaultParentId: string;
    readonly folderId: string;
    readonly name: string;
  },
): Promise<ContainerNode> {
  const { sdk } = session;
  throwIfSeedAborted(session.signal);
  const { nodes } = await loadFolderTree(session);
  const existing = nodes.find((node) => node.id === input.folderId);
  if (existing) {
    return existing;
  }
  const siblingNames = new Set(
    nodes
      .filter((node) => node.parentId === input.defaultParentId)
      .map((node) => node.name),
  );
  const displayName = uniqueFolderName(input.name, siblingNames);
  const tree = await openReadyContainerTree(sdk, captureContinuityScope(sdk));
  const created = await tree.createChild(input.defaultParentId, displayName, {
    id: input.folderId,
  });
  if (!created) {
    throw new Error(`Could not create the ${displayName} folder.`);
  }
  try {
    await waitForFoldersSynced(session, () => tree.getSnapshot().nodes, [
      input.folderId,
    ]);
  } catch (error) {
    if (!String(error).includes(CREATE_FOLDER_ENDPOINT)) throw error;
    throw new Error(
      `Could not create the ${displayName} folder. If you emptied the seeded ${input.name} folder from Trash, the server still reserves its id.`,
      { cause: error },
    );
  }
  return created;
}

export async function ensureRemoteNote(
  session: SeedSession,
  input: {
    readonly containerId: string;
    readonly key: string;
    /** Derives the note's id; defaults to the Sync Refusals namespace. */
    readonly namespace?: string | undefined;
    readonly rootId: string;
    readonly signingPrivateKey: Uint8Array;
    readonly text: string;
  },
): Promise<{ readonly created: boolean; readonly documentId: string }> {
  throwIfSeedAborted(session.signal);
  const localId = deriveSeedLocalId(
    input.signingPrivateKey,
    input.namespace ?? SYNC_REFUSALS_NAMESPACE,
    `${input.rootId}/note/${input.key}`,
  );
  const documentId = await deriveStableDocumentId(localId);
  const lookup = createDocumentHeadLinkSetLoader(
    session.sdk.containerContents.workflowRuntime(),
  );
  const head = await lookup(documentId, undefined, session.userId);
  if (head !== "not-found") {
    return { created: false, documentId };
  }
  const receipt = await session.sdk.documents.createSeeded({
    containerId: input.containerId,
    documentId,
    initialDocumentKind: "note",
    initialText: input.text,
    onRecoveredStaleTarget: () =>
      session.recordExpectedSeedFailure("recovered stale target"),
  });
  if (receipt === "purged") {
    session.recordExpectedSeedFailure("verified purge");
    return { created: false, documentId };
  }
  return { created: true, documentId };
}

export async function waitForSyncIdle(
  session: SeedSession,
  label: string,
): Promise<void> {
  throwIfSeedAborted(session.signal);
  const coordinator = getOrCreateDomainSyncCoordinator(
    session.sdk.runtime.input().state.domainScope,
  );
  const idle = await waitForIdleWithAbort(
    (options) => coordinator.waitForIdle(options),
    SYNC_IDLE_TIMEOUT_MS,
    session.signal,
  );
  throwIfSeedAborted(session.signal);
  session.assertNoFailures();
  if (!idle) {
    throw new Error(`Timed out waiting for ${label} to sync.`);
  }
}

async function seedTrashRefusalFixtures(
  session: SeedSession,
  input: {
    readonly onProgress?: SeedProgressCallback | undefined;
    readonly progressTotal: number;
    readonly rootId: string;
    readonly signingPrivateKey: Uint8Array;
    readonly trashContainerId: string;
  },
) {
  const { sdk, tracer } = session;
  const total = input.progressTotal;
  input.onProgress?.({
    completed: 2,
    step: "Seeding Trashed Refusal Note",
    total,
  });
  const trashedNote = await tracer.span("seed Trashed Refusal Note", () =>
    ensureRemoteNote(session, {
      containerId: input.trashContainerId,
      key: "trashed-refusal-note",
      rootId: input.rootId,
      signingPrivateKey: input.signingPrivateKey,
      text: [
        "Trashed Refusal Note",
        "",
        "This note lives in Trash on the server. Open it in Explorer to verify",
        'the "In Trash — restore to edit." banner and read-only lock.',
      ].join("\n"),
    }),
  );

  input.onProgress?.({
    completed: 3,
    step: "Seeding Trashed Refusal Folder",
    total,
  });
  const trashedFolderId = deriveSeedUuid(
    input.signingPrivateKey,
    SYNC_REFUSALS_NAMESPACE,
    `${input.rootId}/folder/trashed-refusal-folder`,
  );
  const trashedFolder = await tracer.span("seed Trashed Refusal Folder", () =>
    ensureSeedFolder(session, {
      defaultParentId: input.rootId,
      folderId: trashedFolderId,
      name: TRASHED_FOLDER_NAME,
    }),
  );

  input.onProgress?.({
    completed: 4,
    step: "Seeding Archived Trashed Note",
    total,
  });
  await tracer.span("seed Archived Trashed Note", () =>
    ensureRemoteNote(session, {
      containerId: trashedFolderId,
      key: "archived-trashed-note",
      rootId: input.rootId,
      signingPrivateKey: input.signingPrivateKey,
      text: [
        "Archived Trashed Note",
        "",
        "Lives inside Trashed Refusal Folder to verify inherited Trash read-only",
        "behavior on nested folder contents.",
      ].join("\n"),
    }),
  );

  if (trashedFolder.parentId !== input.trashContainerId) {
    input.onProgress?.({
      completed: 5,
      step: "Moving Trashed Refusal Folder to Trash",
      total,
    });
    await tracer.span("move Trashed Refusal Folder to Trash", async () => {
      const tree = await openReadyContainerTree(
        sdk,
        captureContinuityScope(sdk),
      );
      const moved = await tree.moveContainer(
        trashedFolderId,
        input.trashContainerId,
      );
      if (!moved) {
        throw new Error("Could not move Trashed Refusal Folder to Trash.");
      }
      await waitForSyncIdle(session, "Trashed Refusal Folder move");
    });
  }

  return { trashedFolderId, trashedNoteDocumentId: trashedNote.documentId };
}

/**
 * Idempotently populates the signed-in owner's remote sync-refusal fixtures:
 * - `"Sync Refusals"` folder + `"Sync Refusals Guide"` note under personal root
 * - `"Trashed Refusal Note"` in Trash
 * - `"Trashed Refusal Folder"` containing `"Archived Trashed Note"` moved to Trash
 */
export async function seedSyncRefusalsOwnerRemote(
  session: SeedSession,
  input: SeedSyncRefusalsOwnerRemoteInput = {},
): Promise<SeedSyncRefusalsOwnerRemoteResult> {
  const { tracer } = session;
  const onProgress = input.onProgress;
  const total = input.progressTotal ?? 6;
  onProgress?.({ completed: 0, step: "Loading account folders", total });
  const account = await resolveSeedAccount(
    session,
    input.organizationId,
    "seed-sync-refusals",
  );
  const trashContainerId = findTrashContainerId(
    account.folders,
    account.rootId,
    account.organizationId,
  );

  const syncRefusalsFolderId = deriveSeedUuid(
    account.signingPrivateKey,
    SYNC_REFUSALS_NAMESPACE,
    `${account.rootId}/folder/sync-refusals`,
  );
  onProgress?.({
    completed: 0,
    step: "Creating Sync Refusals folder",
    total,
  });
  await tracer.span("seed Sync Refusals folder", () =>
    ensureSeedFolder(session, {
      defaultParentId: account.rootId,
      folderId: syncRefusalsFolderId,
      name: SYNC_REFUSALS_FOLDER_NAME,
    }),
  );

  onProgress?.({ completed: 1, step: "Seeding Sync Refusals Guide", total });
  await tracer.span("seed Sync Refusals Guide", () =>
    ensureRemoteNote(session, {
      containerId: syncRefusalsFolderId,
      key: "guide",
      rootId: account.rootId,
      signingPrivateKey: account.signingPrivateKey,
      text: input.guideText ?? DEFAULT_SYNC_REFUSALS_GUIDE_TEXT,
    }),
  );

  const trash = await seedTrashRefusalFixtures(session, {
    onProgress,
    progressTotal: total,
    rootId: account.rootId,
    signingPrivateKey: account.signingPrivateKey,
    trashContainerId,
  });

  session.assertNoFailures();
  onProgress?.({
    completed: 6,
    step: "Remote refusal fixtures synced",
    total,
  });
  return {
    organizationId: account.organizationId,
    rootId: account.rootId,
    signingPrivateKey: account.signingPrivateKey,
    syncRefusalsFolderId,
    trashContainerId,
    trashedFolderId: trash.trashedFolderId,
    trashedNoteDocumentId: trash.trashedNoteDocumentId,
  };
}
