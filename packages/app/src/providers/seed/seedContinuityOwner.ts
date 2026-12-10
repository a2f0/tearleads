import { ensureContactsContainer } from "@tearleads/app-domain/document-types/continuity/contactsContainer";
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
  hasFolderGrants,
  type SeededFolderGrants,
  seedFolderGrants,
} from "@tearleads/app-domain/providers/seed/seedFolderGrants";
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
} from "@tearleads/app-domain/providers/seed/seedSession";
import {
  admitPeerForSharing,
  desiredPeerAccessLevel,
  shareFolderWithUser,
} from "./seedContinuityPeerSharing";
import type { SeedRunPhase } from "./seedRunTrace";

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

interface PeerShareTracker {
  shareIfNeeded(
    folder: ContinuityFolder,
    folderId: string | null,
  ): Promise<void>;
  sharedFolders(): number;
}

function reportStep(progress: ProgressCounter, step: string): void {
  progress.onProgress?.({
    completed: progress.completed,
    step,
    total: progress.total,
  });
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

function foldersProgressUnits(
  folders: readonly ContinuityFolder[],
  withRoster: boolean,
): number {
  return folders.reduce(
    (sum, folder) => sum + folderProgressUnits(folder, withRoster),
    0,
  );
}

function rosterMemberCount(
  groups: ReturnType<typeof continuityGroups>,
): number {
  return new Set(
    groups.flatMap((group) => group.members.map((member) => member.contactId)),
  ).size;
}

function createPeerShareTracker(
  session: SeedSession,
  progress: ProgressCounter,
  shareFoldersWithUserId: string | null | undefined,
): PeerShareTracker {
  let sharedFolders = 0;
  const sharedFolderIds = new Set<string>();
  return {
    async shareIfNeeded(folder, folderId) {
      const peerAccess = desiredPeerAccessLevel(folder);
      if (
        !folderId ||
        !shareFoldersWithUserId ||
        !peerAccess ||
        sharedFolderIds.has(folderId)
      ) {
        return;
      }
      reportStep(progress, `Sharing ${folder.name} with peer`);
      if (
        await shareFolderWithUser(
          session,
          folderId,
          shareFoldersWithUserId,
          peerAccess,
        )
      ) {
        sharedFolders += 1;
      }
      sharedFolderIds.add(folderId);
    },
    sharedFolders: () => sharedFolders,
  };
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
 * Reports folder progress and shares any granted folder with the peer that was
 * not already shared during the upfront grant-provisioning pass.
 */
function ownerFolderHooks(
  session: SeedSession,
  progress: ProgressCounter,
  input: {
    readonly peerShares: PeerShareTracker;
    readonly withRoster: boolean;
  },
): SeedFolderHooks {
  const folderEnds: number[] = [];
  return {
    folderStarted(folder) {
      throwIfSeedAborted(session.signal);
      folderEnds.push(
        progress.completed + folderProgressUnits(folder, input.withRoster),
      );
      reportStep(progress, `Creating folder ${folder.name}`);
    },
    async folderResolved(folder, folderId) {
      progress.completed += 1;
      await input.peerShares.shareIfNeeded(folder, folderId);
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
}

/** Provisions roster members, peer admission, and only granted folders before documents and blobs. */
async function provisionUpfrontIdentitiesAndGrants(
  run: SeedRun,
  progress: ProgressCounter,
  input: {
    readonly accounts: SeedAccountHost | null;
    readonly assertCurrent: () => void;
    readonly datasetFolders: readonly ContinuityFolder[];
    readonly groups: ReturnType<typeof continuityGroups>;
    readonly onPhase?: ((phase: SeedRunPhase) => void) | undefined;
    readonly peerShares: PeerShareTracker;
    readonly shareFoldersWithUserId?: string | null | undefined;
  },
): Promise<{
  readonly admittedPeerToMembers: boolean;
  readonly folderGrants: SeededFolderGrants | null;
  readonly members: number;
}> {
  const { accounts, datasetFolders } = input;
  const { session, signingPrivateKey } = run;
  const admittedPeerToMembers = await admitPeerForSharing(
    session,
    datasetFolders,
    {
      onPhase: input.onPhase,
      onStep: (step) => reportStep(progress, step),
      shareFoldersWithUserId: input.shareFoldersWithUserId,
    },
  );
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
  const shouldProvisionGrants =
    (accounts !== null || Boolean(input.shareFoldersWithUserId)) &&
    datasetFolders.some(hasFolderGrants);
  if (!shouldProvisionGrants) {
    return { admittedPeerToMembers, folderGrants: null, members };
  }
  const folderGrants = await seedFolderGrants(run, datasetFolders, {
    applyGroupGrants: accounts !== null,
    folderStarted(folder) {
      throwIfSeedAborted(session.signal);
      reportStep(progress, `Creating folder ${folder.name}`);
    },
    async folderResolved(folder, folderId) {
      await input.peerShares.shareIfNeeded(folder, folderId);
    },
  });
  input.assertCurrent();
  session.assertNoFailures();
  input.onPhase?.("folder-grants-done");
  return { admittedPeerToMembers, folderGrants, members };
}

async function runOwnerSeedStage(
  run: SeedRun,
  progress: ProgressCounter,
  input: {
    readonly accounts: SeedAccountHost | null;
    readonly assertCurrent: () => void;
    readonly datasetFolders: readonly ContinuityFolder[];
    readonly documents: readonly SeedDocument[];
    readonly groups: ReturnType<typeof continuityGroups>;
    readonly hooks: SeedFolderHooks;
    readonly onPhase?: ((phase: SeedRunPhase) => void) | undefined;
    readonly peerShares: PeerShareTracker;
    readonly shareFoldersWithUserId?: string | null | undefined;
  },
) {
  const { accounts, assertCurrent, datasetFolders, documents } = input;
  const { rootId, session, signingPrivateKey } = run;
  const { admittedPeerToMembers, folderGrants, members } =
    await provisionUpfrontIdentitiesAndGrants(run, progress, {
      accounts,
      assertCurrent,
      datasetFolders,
      groups: input.groups,
      onPhase: input.onPhase,
      peerShares: input.peerShares,
      shareFoldersWithUserId: input.shareFoldersWithUserId,
    });

  assertCurrent();
  reportStep(progress, "Preparing Contacts container");
  const contactsId = await ensureContactsContainer(session.sdk);
  run.folders.add(contactsId);

  const rootResult = await seedDocumentBatch(
    run,
    documents,
    (document) => (document.kind === "contact" ? contactsId : rootId),
    progress,
  );
  assertCurrent();
  session.assertNoFailures();
  input.onPhase?.("root-documents-done");

  const seededFolders = await seedFolders(
    run,
    datasetFolders,
    accounts && {
      accounts,
      memberRecoveryKey: (contactId) =>
        memberRecoveryKey(signingPrivateKey, contactId),
    },
    input.hooks,
    folderGrants
      ? { grantedFolderIds: folderGrants.grantedFolderIds }
      : undefined,
  );
  return {
    admittedPeerToMembers,
    folders: folderGrants
      ? {
          ...seededFolders,
          grants: folderGrants.grants + seededFolders.grants,
        }
      : seededFolders,
    members,
    rootResult,
  };
}

/**
 * Seeds the Continuity owner vault against any authenticated `SeedSession`.
 * When roster accounts or direct peer sharing are enabled, identities, groups,
 * and only the folders carrying grants (plus any ancestors needed to reach
 * them) are provisioned first, before Contacts, root documents, blobs, and
 * ungranted folders.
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
  input.onPhase?.("account-ready");
  const run = createSeedRun(session, {
    rootId,
    signingPrivateKey,
    datasetSha256,
    readAttachment,
    folders: new Set(existingFolders.map((node) => node.id)),
  });
  const peerShares = createPeerShareTracker(
    session,
    progress,
    input.shareFoldersWithUserId,
  );
  const hooks = ownerFolderHooks(session, progress, {
    peerShares,
    withRoster,
  });

  const seedStage = (accounts: SeedAccountHost | null) =>
    runOwnerSeedStage(run, progress, {
      accounts,
      assertCurrent,
      datasetFolders,
      documents,
      groups,
      hooks,
      onPhase: input.onPhase,
      peerShares,
      shareFoldersWithUserId: input.shareFoldersWithUserId,
    });

  // Each member signs in once, for their identity link and every addition.
  const { admittedPeerToMembers, folders, members, rootResult } = rosterAccounts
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
    sharedFolders: peerShares.sharedFolders(),
    synced: rootResult.written,
  };
}
