import {
  ensureContactsContainer,
  openReadyContainerTree,
} from "@tearleads/app-domain/document-types/continuity/contactsContainer";
import type { ContinuityAssets } from "@tearleads/app-domain/document-types/continuity/continuityAssets";
import {
  type ContinuityFolder,
  continuityFolders,
} from "@tearleads/app-domain/document-types/continuity/continuityFolders";
import { captureContinuityScope } from "@tearleads/app-domain/document-types/continuity/continuityScope";
import {
  continuityDocuments,
  type SeedDocument,
} from "@tearleads/app-domain/document-types/continuity/seedDocuments";
import { resolveSeedAccount } from "@tearleads/app-domain/providers/seed/seedAccount";
import {
  createSeedRun,
  type SeedRun,
  seedContinuityDocument,
} from "@tearleads/app-domain/providers/seed/seedDocument";
import { resolveSeedFolder } from "@tearleads/app-domain/providers/seed/seedFolderTarget";
import {
  type SeedProgressCallback,
  type SeedSession,
  throwIfSeedAborted,
  waitForIdleWithAbort,
} from "@tearleads/app-domain/providers/seed/seedSession";
import { planRosterAdmission } from "@tearleads/app-domain/stores/org-manager/rosterSeed";
import { RESERVED_ORGANIZATION_GROUP_NAMES } from "@tearleads/app-domain/utils/organizationGroupNames";
import { getOrCreateDomainSyncCoordinator } from "@tearleads/client-sdk";
import type { SeedRunPhase } from "./seedRunTrace";

const SHARE_SYNC_IDLE_TIMEOUT_MS = 60_000;

export interface SeedContinuityOwnerInput {
  readonly assets: ContinuityAssets;
  readonly onPhase?: ((phase: SeedRunPhase) => void) | undefined;
  readonly onProgress?: SeedProgressCallback | undefined;
  readonly organizationId?: string | undefined;
  /** Optional verified peer user ID to share granted folders with (demo Peer 2). */
  readonly shareFoldersWithUserId?: string | null | undefined;
}

export interface SeedContinuityOwnerResult {
  readonly admittedPeerToMembers: boolean;
  readonly calendars: number;
  readonly files: number;
  readonly folders: number;
  readonly left: number;
  readonly notes: number;
  readonly purged: number;
  readonly sharedFolders: number;
  readonly synced: number;
}

interface ProgressCounter {
  completed: number;
  readonly onProgress?: SeedProgressCallback | undefined;
  readonly total: number;
}

function reportStep(progress: ProgressCounter, step: string): void {
  progress.onProgress?.({
    completed: progress.completed,
    step,
    total: progress.total,
  });
}

function desiredPeerAccessLevel(
  folder: ContinuityFolder,
): "read" | "write" | null {
  if (folder.grants.length === 0) return null;
  return folder.grants.some((grant) => grant.access === "write")
    ? "write"
    : "read";
}

async function ensurePeerInMembersGroup(
  session: SeedSession,
  targetUserId: string,
): Promise<boolean> {
  const { sdk } = session;
  throwIfSeedAborted(session.signal);
  const directoryAndGroups = await sdk.organizations.loadDirectoryAndGroups();
  const directory = directoryAndGroups?.directory ?? null;
  const memberGroupId = directoryAndGroups?.memberGroupId ?? null;
  if (!directory || !memberGroupId) {
    throw new Error(
      "Could not load the personal organization directory to share folders with peer.",
    );
  }
  const members = await sdk.organizations.loadGroupMembers(memberGroupId);
  const plan = planRosterAdmission({
    directory,
    memberGroupId,
    members,
    userId: targetUserId,
  });
  if (plan.kind === "add-to-member-group") {
    throwIfSeedAborted(session.signal);
    await sdk.organizations.addUserToGroup({
      expectedGroupName: RESERVED_ORGANIZATION_GROUP_NAMES.members,
      groupId: plan.memberGroupId,
      targetUserId: plan.userId,
    });
    session.assertNoFailures();
    return true;
  }
  return false;
}

async function shareFolderWithUser(
  session: SeedSession,
  folderId: string,
  targetUserId: string,
  access: "read" | "write",
): Promise<boolean> {
  const { sdk } = session;
  throwIfSeedAborted(session.signal);
  const info = await sdk.containerContents.loadContainerInfo({
    containerId: folderId,
    remoteInfoMode: "always",
  });
  const alreadyGranted =
    info.remoteInfo?.grants.some(
      (grant) =>
        grant.subjectType === "user" &&
        grant.subjectId === targetUserId &&
        (grant.accessLevel === access ||
          (access === "read" && grant.accessLevel === "write")),
    ) ?? false;
  if (alreadyGranted) {
    return false;
  }
  const tree = await openReadyContainerTree(sdk, captureContinuityScope(sdk));
  const shared = await tree.shareWithUser(folderId, targetUserId, access);
  if (!shared) {
    throw new Error("Could not share seeded folder with peer.");
  }
  const coordinator = getOrCreateDomainSyncCoordinator(
    sdk.runtime.input().state.domainScope,
  );
  const idle = await waitForIdleWithAbort(
    (options) => coordinator.waitForIdle(options),
    SHARE_SYNC_IDLE_TIMEOUT_MS,
    session.signal,
  );
  throwIfSeedAborted(session.signal);
  session.assertNoFailures();
  if (!idle) {
    throw new Error("Timed out waiting for peer folder share to sync.");
  }
  return true;
}

function countOwnerSeedItems(
  rootDocumentCount: number,
  folders: readonly ContinuityFolder[],
): number {
  let total = rootDocumentCount;
  for (const folder of folders) {
    total +=
      1 + folder.notes.length + folder.files.length + folder.calendars.length;
  }
  return total;
}

async function seedDocumentBatch(
  run: SeedRun,
  documents: readonly SeedDocument[],
  resolveContainerId: (document: SeedDocument) => string,
  progress: ProgressCounter,
): Promise<{ readonly purged: number; readonly written: number }> {
  let purged = 0;
  let written = 0;
  for (const document of documents) {
    throwIfSeedAborted(run.session.signal);
    reportStep(progress, `Seeding ${document.key}`);
    const seeded = await seedContinuityDocument(
      run,
      document,
      resolveContainerId(document),
    );
    if (seeded === "purged") purged += 1;
    else written += 1;
    progress.completed += 1;
  }
  return { purged, written };
}

async function seedOwnerFolder(
  run: SeedRun,
  folder: ContinuityFolder,
  shareFoldersWithUserId: string | null | undefined,
  progress: ProgressCounter,
) {
  throwIfSeedAborted(run.session.signal);
  reportStep(progress, `Creating folder ${folder.name}`);
  const folderId = await run.session.tracer.span(`folder ${folder.name}`, () =>
    resolveSeedFolder(run, folder),
  );
  progress.completed += 1;
  if (!folderId) {
    progress.completed +=
      folder.notes.length + folder.files.length + folder.calendars.length;
    return {
      calendars: 0,
      files: 0,
      folders: 0,
      left: 1,
      notes: 0,
      sharedFolders: 0,
    };
  }
  run.folders.add(folderId);
  let sharedFolders = 0;
  const peerAccess = desiredPeerAccessLevel(folder);
  if (shareFoldersWithUserId && peerAccess) {
    reportStep(progress, `Sharing ${folder.name} with peer`);
    const newlyShared = await shareFolderWithUser(
      run.session,
      folderId,
      shareFoldersWithUserId,
      peerAccess,
    );
    if (newlyShared) sharedFolders = 1;
  }

  const inFolder = () => folderId;
  const notes = await seedDocumentBatch(
    run,
    folder.notes.map((entry) => entry.document),
    inFolder,
    progress,
  );
  const files = await seedDocumentBatch(
    run,
    folder.files.map((entry) => entry.document),
    inFolder,
    progress,
  );
  const calendars = await seedDocumentBatch(
    run,
    folder.calendars,
    inFolder,
    progress,
  );

  return {
    calendars: calendars.written,
    files: files.written,
    folders: 1,
    left: 0,
    notes: notes.written,
    sharedFolders,
  };
}

async function seedOwnerFolders(
  run: SeedRun,
  datasetFolders: readonly ContinuityFolder[],
  shareFoldersWithUserId: string | null | undefined,
  progress: ProgressCounter,
) {
  const totals = {
    calendars: 0,
    files: 0,
    folders: 0,
    left: 0,
    notes: 0,
    sharedFolders: 0,
  };
  for (const folder of datasetFolders) {
    const seeded = await seedOwnerFolder(
      run,
      folder,
      shareFoldersWithUserId,
      progress,
    );
    totals.calendars += seeded.calendars;
    totals.files += seeded.files;
    totals.folders += seeded.folders;
    totals.left += seeded.left;
    totals.notes += seeded.notes;
    totals.sharedFolders += seeded.sharedFolders;
  }
  return totals;
}

/**
 * Seeds the Continuity owner vault (contacts, root notes & structured files,
 * folders with their notes/files/calendars, and optional direct peer sharing)
 * against any authenticated `SeedSession`.
 */
export async function seedContinuityOwner(
  session: SeedSession,
  input: SeedContinuityOwnerInput,
): Promise<SeedContinuityOwnerResult> {
  const { sdk } = session;
  const { assertCurrent } = captureContinuityScope(sdk);

  input.onProgress?.({ step: "Loading account folders" });
  const {
    rootId,
    signingPrivateKey,
    folders: existingFolders,
  } = await resolveSeedAccount(session, input.organizationId);
  throwIfSeedAborted(session.signal);

  const { spec, datasetSha256, readAttachment } = input.assets;
  const documents = continuityDocuments(spec);
  const datasetFolders = continuityFolders(spec);
  const progress: ProgressCounter = {
    completed: 0,
    onProgress: input.onProgress,
    total: countOwnerSeedItems(documents.length, datasetFolders),
  };

  assertCurrent();
  reportStep(progress, "Preparing Contacts container");
  const contactsId = await ensureContactsContainer(sdk);
  input.onPhase?.("account-ready");
  const run = createSeedRun(session, {
    rootId,
    signingPrivateKey,
    datasetSha256,
    readAttachment,
    folders: new Set([...existingFolders.map((node) => node.id), contactsId]),
  });

  const rootResult = await seedDocumentBatch(
    run,
    documents,
    (document) => (document.kind === "contact" ? contactsId : rootId),
    progress,
  );
  assertCurrent();
  session.assertNoFailures();
  input.onPhase?.("root-documents-done");

  let admittedPeerToMembers = false;
  const needsPeerSharing =
    Boolean(input.shareFoldersWithUserId) &&
    datasetFolders.some((folder) => desiredPeerAccessLevel(folder) !== null);
  if (input.shareFoldersWithUserId && needsPeerSharing) {
    reportStep(progress, "Ensuring peer membership in organization");
    admittedPeerToMembers = await ensurePeerInMembersGroup(
      session,
      input.shareFoldersWithUserId,
    );
    if (admittedPeerToMembers) {
      input.onPhase?.("peer-admitted");
    }
  }

  const folderTotals = await seedOwnerFolders(
    run,
    datasetFolders,
    input.shareFoldersWithUserId,
    progress,
  );

  assertCurrent();
  session.assertNoFailures();
  input.onPhase?.("folders-done");
  input.onProgress?.({
    completed: progress.total,
    step: "Finalizing",
    total: progress.total,
  });

  return {
    admittedPeerToMembers,
    ...folderTotals,
    purged: rootResult.purged,
    synced: rootResult.written,
  };
}
