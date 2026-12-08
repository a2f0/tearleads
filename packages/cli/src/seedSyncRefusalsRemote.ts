import {
  APP_DOCUMENT_PROJECTOR_DEFINITIONS,
  captureContinuityScope,
  continuityRosterActions,
  openReadyContainerTree,
  seedRosterEntry,
} from "@tearleads/app-domain/continuity";
import {
  deriveSeedRecoveryKey,
  deriveSeedUuid,
  ensureRemoteNote,
  ensureSeedFolder,
  resolveSeedAccount,
  SYNC_REFUSALS_NAMESPACE,
  seedSyncRefusalsOwnerRemote,
  settleSeedStep,
  waitForSyncIdle,
} from "@tearleads/app-domain/seed";
import type { LegalTermsAgreement } from "./legalTerms";
import { registerAccount } from "./registerAccount";
import { type CliSession, withSession } from "./session";

const READ_ONLY_SHARED_FOLDER_NAME = "Read-Only Shared Refusals";
const COLLABORATOR_KEY_SALT =
  "tearleads.sync-refusals/collaborator-recovery-key/v1";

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
        collabSession.signal,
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
  const owner = await seedSyncRefusalsOwnerRemote(session, {
    organizationId: input.organizationId,
  });
  const shared = await seedReadOnlyCollaboratorShare(session, {
    agreeToLegalTerms: input.agreeToLegalTerms,
    apiBaseUrl: input.apiBaseUrl,
    ownerSigningPrivateKey: owner.signingPrivateKey,
  });

  session.assertNoFailures();
  return {
    ...owner,
    collaboratorOrganizationId: shared.collaboratorOrganizationId,
    collaboratorUserId: shared.collaboratorUserId,
    readOnlySharedDocumentId: shared.documentId,
    readOnlySharedFolderId: shared.folderId,
  };
}
