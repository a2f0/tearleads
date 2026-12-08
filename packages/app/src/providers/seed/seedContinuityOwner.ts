import {
  ensureContactsContainer,
  openReadyContainerTree,
} from "@tearleads/app-domain/document-types/continuity/contactsContainer";
import type { ContinuityAssets } from "@tearleads/app-domain/document-types/continuity/continuityAssets";
import {
  type ContinuityFolder,
  continuityFolders,
} from "@tearleads/app-domain/document-types/continuity/continuityFolders";
import { continuityGroups } from "@tearleads/app-domain/document-types/continuity/continuityRoster";
import { captureContinuityScope } from "@tearleads/app-domain/document-types/continuity/continuityScope";
import {
  continuityDocuments,
  type SeedDocument,
} from "@tearleads/app-domain/document-types/continuity/seedDocuments";
import { resolveSeedAccount } from "@tearleads/app-domain/providers/seed/seedAccount";
import {
  type SeedAccountHost,
  withPooledSeedSessions,
} from "@tearleads/app-domain/providers/seed/seedAccountHost";
import {
  createSeedRun,
  type SeedRun,
  seedContinuityDocument,
} from "@tearleads/app-domain/providers/seed/seedDocument";
import {
  type SeededFolders,
  type SeedFolderHooks,
  seedFolders,
} from "@tearleads/app-domain/providers/seed/seedFolders";
import {
  memberRecoveryKey,
  seedRoster,
} from "@tearleads/app-domain/providers/seed/seedRoster";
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
  /**
   * The accounts the owner's key derives for the dataset's group members.
   * With them the seed adds each member to the roster and their groups,
   * grants each folder's groups their access, and has the members make their
   * additions to the shared notes and files, as `seed --roster` does.
   */
  readonly rosterAccounts?: SeedAccountHost | null | undefined;
  /** Optional verified peer user ID to share granted folders with (demo Peer 2). */
  readonly shareFoldersWithUserId?: string | null | undefined;
}

export interface SeedContinuityOwnerResult extends SeededFolders {
  readonly admittedPeerToMembers: boolean;
  readonly purged: number;
  /** Roster members provisioned or found again; 0 without roster accounts. */
  readonly rosterMembers: number;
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

function folderAdditions(folder: ContinuityFolder): number {
  return [...folder.notes, ...folder.files].reduce(
    (sum, item) => sum + item.additions.length,
    0,
  );
}

/** Progress units one dataset folder reports: itself, its documents, children, and members' additions. */
function folderProgressUnits(
  folder: ContinuityFolder,
  withRoster: boolean,
): number {
  return (
    1 +
    folder.notes.length +
    folder.files.length +
    folder.calendars.length +
    (withRoster ? folderAdditions(folder) : 0) +
    foldersProgressUnits(folder.folders, withRoster)
  );
}

function hasGrantedFolder(folders: readonly ContinuityFolder[]): boolean {
  return folders.some(
    (folder) =>
      desiredPeerAccessLevel(folder) !== null ||
      hasGrantedFolder(folder.folders),
  );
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

/**
 * Reports folder progress and shares each granted folder with the peer, if
 * any, as soon as it resolves and before its documents are written.
 */
function ownerFolderHooks(
  session: SeedSession,
  progress: ProgressCounter,
  input: {
    readonly shareFoldersWithUserId: string | null | undefined;
    readonly withRoster: boolean;
  },
): { readonly hooks: SeedFolderHooks; readonly sharedFolders: () => number } {
  let sharedFolders = 0;
  const folderEnds: number[] = [];
  const hooks: SeedFolderHooks = {
    folderStarted(folder) {
      throwIfSeedAborted(session.signal);
      folderEnds.push(
        progress.completed + folderProgressUnits(folder, input.withRoster),
      );
      reportStep(progress, `Creating folder ${folder.name}`);
    },
    async folderResolved(folder, folderId) {
      progress.completed += 1;
      const peerAccess = desiredPeerAccessLevel(folder);
      if (!folderId || !input.shareFoldersWithUserId || !peerAccess) return;
      reportStep(progress, `Sharing ${folder.name} with peer`);
      if (
        await shareFolderWithUser(
          session,
          folderId,
          input.shareFoldersWithUserId,
          peerAccess,
        )
      ) {
        sharedFolders += 1;
      }
    },
    // Documents and additions the seed skipped still count as done.
    folderFinished() {
      const folderEnd = folderEnds.pop();
      if (folderEnd !== undefined) progress.completed = folderEnd;
    },
    documentStarted(key) {
      throwIfSeedAborted(session.signal);
      reportStep(progress, `Seeding ${key}`);
    },
    documentFinished() {
      progress.completed += 1;
    },
    additionStarted(author, key) {
      throwIfSeedAborted(session.signal);
      reportStep(progress, `Adding ${author}'s edit to ${key}`);
    },
    additionFinished() {
      progress.completed += 1;
    },
  };
  return { hooks, sharedFolders: () => sharedFolders };
}

/** Adds the roster when accounts are given, then seeds the dataset folders. */
async function seedRosterAndFolders(
  run: SeedRun,
  progress: ProgressCounter,
  input: {
    readonly accounts: SeedAccountHost | null;
    readonly datasetFolders: readonly ContinuityFolder[];
    readonly groups: ReturnType<typeof continuityGroups>;
    readonly hooks: SeedFolderHooks;
    readonly onPhase?: ((phase: SeedRunPhase) => void) | undefined;
  },
): Promise<{ readonly folders: SeededFolders; readonly members: number }> {
  const { accounts } = input;
  const { session, signingPrivateKey } = run;
  let members = 0;
  if (accounts) {
    const rosterStart = progress.completed;
    const roster = await seedRoster(session, {
      accounts,
      groups: input.groups,
      onMember(name) {
        throwIfSeedAborted(session.signal);
        reportStep(progress, `Adding ${name} to the roster`);
        progress.completed += 1;
      },
      signingPrivateKey,
    });
    members = roster.members;
    progress.completed = rosterStart + rosterMemberCount(input.groups);
    input.onPhase?.("roster-done");
  }
  const folders = await seedFolders(
    run,
    input.datasetFolders,
    accounts && {
      accounts,
      memberRecoveryKey: (contactId) =>
        memberRecoveryKey(signingPrivateKey, contactId),
    },
    input.hooks,
  );
  return { folders, members };
}

function foldersProgressUnits(
  folders: readonly ContinuityFolder[],
  withRoster: boolean,
): number {
  return folders.reduce(
    (sum, folder) => sum + folderProgressUnits(folder, withRoster),
    0,
  );
}

/** Admits the peer to the members group when some folder is shared with it. */
async function admitPeerForSharing(
  session: SeedSession,
  progress: ProgressCounter,
  datasetFolders: readonly ContinuityFolder[],
  input: Pick<SeedContinuityOwnerInput, "onPhase" | "shareFoldersWithUserId">,
): Promise<boolean> {
  const peerUserId = input.shareFoldersWithUserId;
  if (!peerUserId || !hasGrantedFolder(datasetFolders)) {
    return false;
  }
  reportStep(progress, "Ensuring peer membership in organization");
  const admitted = await ensurePeerInMembersGroup(session, peerUserId);
  if (admitted) input.onPhase?.("peer-admitted");
  return admitted;
}

function rosterMemberCount(
  groups: ReturnType<typeof continuityGroups>,
): number {
  return new Set(
    groups.flatMap((group) => group.members.map((member) => member.contactId)),
  ).size;
}

/**
 * Seeds the Continuity owner vault (contacts, root notes & structured files,
 * folders with their notes/files/calendars, optional direct peer sharing, and
 * with roster accounts the roster, group grants, and members' additions)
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
  const rosterAccounts = input.rosterAccounts ?? null;
  const groups = rosterAccounts ? continuityGroups(spec) : [];
  const withRoster = rosterAccounts !== null;
  const progress: ProgressCounter = {
    completed: 0,
    onProgress: input.onProgress,
    total:
      documents.length +
      rosterMemberCount(groups) +
      foldersProgressUnits(datasetFolders, withRoster),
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

  const admittedPeerToMembers = await admitPeerForSharing(
    session,
    progress,
    datasetFolders,
    input,
  );

  const { hooks, sharedFolders } = ownerFolderHooks(session, progress, {
    shareFoldersWithUserId: input.shareFoldersWithUserId,
    withRoster,
  });
  const seedStage = (accounts: SeedAccountHost | null) =>
    seedRosterAndFolders(run, progress, {
      accounts,
      datasetFolders,
      groups,
      hooks,
      onPhase: input.onPhase,
    });
  // Each member signs in once, for their identity link and every addition.
  const { folders, members } = rosterAccounts
    ? await withPooledSeedSessions(rosterAccounts, seedStage)
    : await seedStage(null);

  assertCurrent();
  session.assertNoFailures();
  input.onPhase?.("folders-done");
  input.onProgress?.({
    completed: progress.total,
    step: "Finalizing",
    total: progress.total,
  });

  return {
    ...folders,
    admittedPeerToMembers,
    purged: rootResult.purged,
    rosterMembers: members,
    sharedFolders: sharedFolders(),
    synced: rootResult.written,
  };
}
