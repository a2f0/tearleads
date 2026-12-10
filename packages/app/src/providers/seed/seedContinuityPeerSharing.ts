import { openReadyContainerTree } from "@tearleads/app-domain/document-types/continuity/contactsContainer";
import type { ContinuityFolder } from "@tearleads/app-domain/document-types/continuity/continuityFolders";
import { captureContinuityScope } from "@tearleads/app-domain/document-types/continuity/continuityScope";
import { hasFolderGrants } from "@tearleads/app-domain/providers/seed/seedFolderGrants";
import {
  type SeedSession,
  throwIfSeedAborted,
  waitForIdleWithAbort,
} from "@tearleads/app-domain/providers/seed/seedSession";
import { planRosterAdmission } from "@tearleads/app-domain/stores/org-manager/rosterSeed";
import { RESERVED_ORGANIZATION_GROUP_NAMES } from "@tearleads/app-domain/utils/organizationGroupNames";
import { getOrCreateDomainSyncCoordinator } from "@tearleads/client-sdk";
import type { SeedRunPhase } from "./seedRunTrace";

const SHARE_SYNC_IDLE_TIMEOUT_MS = 60_000;

export function desiredPeerAccessLevel(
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

/** Admits the peer to the members group when some folder is shared with it. */
export async function admitPeerForSharing(
  session: SeedSession,
  datasetFolders: readonly ContinuityFolder[],
  input: {
    readonly onPhase?: ((phase: SeedRunPhase) => void) | undefined;
    readonly onStep: (step: string) => void;
    readonly shareFoldersWithUserId?: string | null | undefined;
  },
): Promise<boolean> {
  const peerUserId = input.shareFoldersWithUserId;
  if (!peerUserId || !datasetFolders.some(hasFolderGrants)) {
    return false;
  }
  input.onStep("Ensuring peer membership in organization");
  const admitted = await ensurePeerInMembersGroup(session, peerUserId);
  if (admitted) input.onPhase?.("peer-admitted");
  return admitted;
}

export async function shareFolderWithUser(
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
