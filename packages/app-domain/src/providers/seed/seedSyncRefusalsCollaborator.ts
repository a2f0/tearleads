import { openReadyContainerTree } from "../../document-types/continuity/contactsContainer";
import {
  continuityRosterActions,
  seedRosterEntry,
} from "../../document-types/continuity/continuityRoster";
import { captureContinuityScope } from "../../document-types/continuity/continuityScope";
import {
  deriveSeedRecoveryKey,
  deriveSeedUuid,
  resolveSeedAccount,
  settleSeedStep,
} from "./seedAccount";
import type { SeedAccountHost, SeedAccountSession } from "./seedAccountHost";
import type { SeedProgressCallback, SeedSession } from "./seedSession";
import {
  ensureRemoteNote,
  ensureSeedFolder,
  type SeedSyncRefusalsOwnerRemoteResult,
  SYNC_REFUSALS_NAMESPACE,
  seedSyncRefusalsOwnerRemote,
  waitForSyncIdle,
} from "./seedSyncRefusalsRemote";

const READ_ONLY_SHARED_FOLDER_NAME = "Read-Only Shared Refusals";
const COLLABORATOR_KEY_SALT =
  "tearleads.sync-refusals/collaborator-recovery-key/v1";
/** Remote steps the owner's fixtures report before the collaborator's share. */
const OWNER_REMOTE_STEPS = 6;

export interface SeedSyncRefusalsRemoteInput {
  /** Registers and signs in as the derived read-only collaborator. */
  readonly accounts: SeedAccountHost;
  readonly guideText?: string | undefined;
  readonly onProgress?: SeedProgressCallback | undefined;
  readonly organizationId?: string | undefined;
  /** Override total step count when remote seeding is part of a larger run. */
  readonly progressTotal?: number | undefined;
}

export interface SeedSyncRefusalsRemoteResult
  extends SeedSyncRefusalsOwnerRemoteResult {
  readonly collaboratorOrganizationId: string;
  readonly collaboratorUserId: string;
  readonly readOnlySharedDocumentId: string;
  readonly readOnlySharedFolderId: string;
}

async function shareReadOnlyFolderFromCollaborator(
  collabSession: SeedAccountSession,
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

/**
 * Registers the collaborator account the owner's signing key derives, has it
 * admit the owner to its organization, and share its
 * `"Read-Only Shared Refusals"` folder with the owner read-only.
 */
async function seedReadOnlyCollaboratorShare(
  ownerSession: SeedSession,
  input: {
    readonly accounts: SeedAccountHost;
    readonly ownerSigningPrivateKey: Uint8Array;
  },
) {
  const { accounts } = input;
  const collaboratorRecoveryKey = deriveSeedRecoveryKey(
    input.ownerSigningPrivateKey,
    COLLABORATOR_KEY_SALT,
    "readonly-collaborator",
  );
  const account = await ownerSession.tracer.span(
    "provision read-only collaborator",
    () => accounts.registerAccount(collaboratorRecoveryKey),
  );
  const ownerLink = await ownerSession.sdk.userIdentities.createLink(
    accounts.identityLinkUrl,
  );
  const shared = await accounts.withSession(
    collaboratorRecoveryKey,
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
  session: SeedSession,
  input: SeedSyncRefusalsRemoteInput,
): Promise<SeedSyncRefusalsRemoteResult> {
  const total = input.progressTotal ?? OWNER_REMOTE_STEPS + 1;
  const owner = await seedSyncRefusalsOwnerRemote(session, {
    guideText: input.guideText,
    onProgress: input.onProgress,
    organizationId: input.organizationId,
    progressTotal: total,
  });
  input.onProgress?.({
    completed: OWNER_REMOTE_STEPS,
    step: "Sharing a read-only folder from a derived collaborator",
    total,
  });
  const shared = await seedReadOnlyCollaboratorShare(session, {
    accounts: input.accounts,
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
