import {
  type ContainerNode,
  createDocumentHeadLinkSetLoader,
  deriveStableDocumentId,
  getOrCreateDomainSyncCoordinator,
} from "@tearleads/client-sdk";
import {
  APP_DOCUMENT_PROJECTOR_DEFINITIONS,
  captureContinuityScope,
  continuityRosterActions,
  openReadyContainerTree,
  seedRosterEntry,
} from "app/continuity";
import { PROVISIONED_SYSTEM_CONTAINER_SPECS } from "app/host/provisionedSystemContainers";
import { waitForFoldersSynced } from "./folderSync";
import { loadFolderTree, uniqueFolderName } from "./folderTree";
import type { LegalTermsAgreement } from "./legalTerms";
import { registerAccount } from "./registerAccount";
import {
  deriveSeedLocalId,
  deriveSeedRecoveryKey,
  deriveSeedUuid,
  resolveSeedAccount,
  settleSeedStep,
} from "./seedAccount";
import { type CliSession, withSession } from "./session";

export const SYNC_REFUSALS_NAMESPACE = "tearleads.sync-refusals";
const SYNC_REFUSALS_FOLDER_NAME = "Sync Refusals";
const TRASHED_FOLDER_NAME = "Trashed Refusal Folder";
const READ_ONLY_SHARED_FOLDER_NAME = "Read-Only Shared Refusals";
const COLLABORATOR_KEY_SALT =
  "tearleads.sync-refusals/collaborator-recovery-key/v1";
const CREATE_FOLDER_ENDPOINT = "POST /containers/with-metadata-document";
const SYNC_IDLE_TIMEOUT_MS = 60_000;

export interface SeedSyncRefusalsRemoteInput {
  readonly agreeToLegalTerms: LegalTermsAgreement;
  readonly apiBaseUrl: string;
  readonly organizationId: string | undefined;
}

export interface SeedSyncRefusalsRemoteResult {
  readonly collaboratorOrganizationId: string;
  readonly collaboratorUserId: string;
  readonly organizationId: string;
  readonly readOnlySharedDocumentId: string;
  readonly readOnlySharedFolderId: string;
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

async function ensureSeedFolder(
  session: CliSession,
  input: {
    readonly defaultParentId: string;
    readonly folderId: string;
    readonly name: string;
  },
): Promise<ContainerNode> {
  const { sdk } = session;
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

async function ensureRemoteNote(
  session: CliSession,
  input: {
    readonly containerId: string;
    readonly key: string;
    readonly rootId: string;
    readonly signingPrivateKey: Uint8Array;
    readonly text: string;
  },
): Promise<{ readonly created: boolean; readonly documentId: string }> {
  const localId = deriveSeedLocalId(
    input.signingPrivateKey,
    SYNC_REFUSALS_NAMESPACE,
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

async function waitForSyncIdle(session: CliSession, label: string) {
  const coordinator = getOrCreateDomainSyncCoordinator(
    session.sdk.runtime.input().state.domainScope,
  );
  const idle = await coordinator.waitForIdle({
    timeoutMs: SYNC_IDLE_TIMEOUT_MS,
  });
  session.assertNoFailures();
  if (!idle) {
    throw new Error(`Timed out waiting for ${label} to sync.`);
  }
}

async function shareReadOnlyFolderFromCollaborator(
  collabSession: CliSession,
  ownerLink: string,
): Promise<{ readonly documentId: string; readonly folderId: string }> {
  const { sdk } = collabSession;
  const collabAccount = await resolveSeedAccount(
    collabSession,
    undefined,
    "seed-sync-refusals",
  );
  const { userId: ownerUserId } =
    await sdk.userIdentities.verifyLink(ownerLink);

  const actions = await continuityRosterActions(sdk);
  await collabSession.tracer.span(
    "admit owner to collaborator organization",
    () =>
      settleSeedStep(
        () =>
          seedRosterEntry(actions, ownerUserId, {
            firstName: "Refusal",
            lastName: "Inspector",
          }),
        "Could not add the signed-in account to the collaborator organization.",
      ),
  );

  const folderId = deriveSeedUuid(
    collabAccount.signingPrivateKey,
    SYNC_REFUSALS_NAMESPACE,
    `${collabAccount.rootId}/folder/readonly-shared`,
  );
  await ensureSeedFolder(collabSession, {
    defaultParentId: collabAccount.rootId,
    folderId,
    name: READ_ONLY_SHARED_FOLDER_NAME,
  });

  const { documentId } = await ensureRemoteNote(collabSession, {
    containerId: folderId,
    key: "readonly-shared-spec",
    rootId: collabAccount.rootId,
    signingPrivateKey: collabAccount.signingPrivateKey,
    text: [
      "Read-Only Shared Spec",
      "",
      "This folder is owned by a derived collaborator account and shared",
      "read-only with your account. Open it in Explorer to verify read-only",
      'badges, disabled edits, and the "Save a copy to..." escape hatch.',
    ].join("\n"),
  });

  const info = await sdk.containerContents.loadContainerInfo({
    containerId: folderId,
    remoteInfoMode: "always",
  });
  const alreadyGranted =
    info.remoteInfo?.grants.some(
      (grant) =>
        grant.subjectType === "user" &&
        grant.subjectId === ownerUserId &&
        grant.accessLevel === "read",
    ) ?? false;
  if (!alreadyGranted) {
    const tree = await openReadyContainerTree(sdk, captureContinuityScope(sdk));
    const shared = await tree.shareWithUser(folderId, ownerUserId, "read");
    if (!shared) {
      throw new Error(
        "Could not share the read-only refusal folder with the signed-in account.",
      );
    }
    await waitForSyncIdle(collabSession, "read-only folder share");
  }

  collabSession.assertNoFailures();
  return { documentId, folderId };
}

async function seedReadOnlyCollaboratorShare(
  ownerSession: CliSession,
  input: {
    readonly agreeToLegalTerms: LegalTermsAgreement;
    readonly apiBaseUrl: string;
    readonly ownerSigningPrivateKey: Uint8Array;
  },
) {
  const collaboratorRecoveryKey = deriveSeedRecoveryKey(
    input.ownerSigningPrivateKey,
    COLLABORATOR_KEY_SALT,
    "readonly-collaborator",
  );
  const account = await ownerSession.tracer.span(
    "provision read-only collaborator",
    () =>
      registerAccount({
        agreeToLegalTerms: input.agreeToLegalTerms,
        apiBaseUrl: input.apiBaseUrl,
        recoveryKey: collaboratorRecoveryKey,
        tracer: ownerSession.tracer,
      }),
  );
  const ownerLink = await ownerSession.sdk.userIdentities.createLink(
    input.apiBaseUrl,
  );
  const shared = await withSession(
    {
      apiBaseUrl: input.apiBaseUrl,
      automaticSessionRenewal: false,
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      recoveryKey: collaboratorRecoveryKey,
      tracer: ownerSession.tracer,
    },
    (collabSession) =>
      shareReadOnlyFolderFromCollaborator(collabSession, ownerLink),
  );
  return {
    collaboratorOrganizationId: account.organizationId,
    collaboratorUserId: account.userId,
    ...shared,
  };
}

const GUIDE_TEXT = [
  "Sync Refusals Guide",
  "",
  "This workspace was seeded with scripts/dev/seedSyncRefusals.sh so you can",
  "inspect every sync refusal, Trash, read-only, and Recovery surface:",
  "",
  "1. Live remote fixtures (survive full online sync):",
  "   - Trash: Trashed Refusal Note and Trashed Refusal Folder -> Archived Trashed Note.",
  "   - Foreign read-only share: Read-Only Shared Refusals -> Read-Only Shared Spec.",
  "",
  "2. Local refusal & recovery fixtures (restored from the .tbu archive; stay inert online):",
  "   - Recovery: Active-org orphan, detached-org orphan, detached retained folder,",
  "     detached pending folder move, and remotely_purged with preserved offline edits.",
  "   - Sync Refusals folder: three refused document moves (move_access_denied,",
  "     move_partially_applied, destination_deleted), empty discardable",
  "     Blocked Folder: Foreign Parent (foreign_container_create), and held",
  "     Blocked Folder: Path Too Deep (path_too_deep) containing write_access_denied,",
  "     two_factor_required, request_too_large, rekey_attempts_exhausted, and",
  "     incoming_update_quarantined (2 voided updates + 1 peer preemption).",
  "",
  "Note: local_sync_notices is device-local and omitted from .tbu backups.",
  "To observe a live notice banner, move a deeply nested folder past the depth",
  "limit while online.",
].join("\n");

async function seedTrashRefusalFixtures(
  session: CliSession,
  input: {
    readonly rootId: string;
    readonly signingPrivateKey: Uint8Array;
    readonly trashContainerId: string;
  },
) {
  const { sdk, tracer } = session;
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
 * Idempotently populates live remote refusal fixtures on the target API:
 * - `"Sync Refusals"` folder + `"Sync Refusals Guide"` note under personal root
 * - `"Trashed Refusal Note"` in Trash
 * - `"Trashed Refusal Folder"` containing `"Archived Trashed Note"` moved to Trash
 * - Derived collaborator account sharing `"Read-Only Shared Refusals"` read-only
 */
export async function seedSyncRefusalsRemote(
  session: CliSession,
  input: SeedSyncRefusalsRemoteInput,
): Promise<SeedSyncRefusalsRemoteResult> {
  const { tracer } = session;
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
  await tracer.span("seed Sync Refusals folder", () =>
    ensureSeedFolder(session, {
      defaultParentId: account.rootId,
      folderId: syncRefusalsFolderId,
      name: SYNC_REFUSALS_FOLDER_NAME,
    }),
  );

  await tracer.span("seed Sync Refusals Guide", () =>
    ensureRemoteNote(session, {
      containerId: syncRefusalsFolderId,
      key: "guide",
      rootId: account.rootId,
      signingPrivateKey: account.signingPrivateKey,
      text: GUIDE_TEXT,
    }),
  );

  const trash = await seedTrashRefusalFixtures(session, {
    rootId: account.rootId,
    signingPrivateKey: account.signingPrivateKey,
    trashContainerId,
  });
  const shared = await seedReadOnlyCollaboratorShare(session, {
    agreeToLegalTerms: input.agreeToLegalTerms,
    apiBaseUrl: input.apiBaseUrl,
    ownerSigningPrivateKey: account.signingPrivateKey,
  });

  session.assertNoFailures();
  return {
    collaboratorOrganizationId: shared.collaboratorOrganizationId,
    collaboratorUserId: shared.collaboratorUserId,
    organizationId: account.organizationId,
    readOnlySharedDocumentId: shared.documentId,
    readOnlySharedFolderId: shared.folderId,
    rootId: account.rootId,
    signingPrivateKey: account.signingPrivateKey,
    syncRefusalsFolderId,
    trashContainerId,
    trashedFolderId: trash.trashedFolderId,
    trashedNoteDocumentId: trash.trashedNoteDocumentId,
  };
}
