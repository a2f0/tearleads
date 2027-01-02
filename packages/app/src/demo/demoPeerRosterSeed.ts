import {
  type RosterSeedActions,
  seedRosterEntry,
} from "@tearleads/app-domain/stores/org-manager/rosterSeed";
import {
  attemptDemoSeed,
  type DemoSeedLogger,
  type DemoSeedOutcome,
} from "./demoPeerSeedLoop";

// Demo-only roster seeding. The demo panes each register their own personal
// organization and add the opposite pane's peer to its roster through the
// shared roster seeder (stores/org-manager/rosterSeed.ts), nicknamed after the
// peer's pane. This module holds the demo's gate and its logging wrapper, kept
// pure so they are unit-testable apart from the React effect that retries.

// Preconditions the pane must satisfy before it can attempt to seed the peer
// onto its roster. Mirrors the org-manager `canImportRosterUser` gate: an
// authenticated session on the pane's own personal organization with a resolved
// organization and user id plus the local signing/encapsulation material the
// member-group policy write requires.
interface DemoPeerRosterSeedGate {
  readonly canWrite: boolean;
  readonly isAuthenticated: boolean;
  readonly isPersonalOrganization: boolean;
  readonly peerUserId: string | null;
}

export function shouldAttemptRosterSeed(gate: DemoPeerRosterSeedGate): boolean {
  return (
    gate.canWrite &&
    gate.isAuthenticated &&
    gate.isPersonalOrganization &&
    (gate.peerUserId ?? "").trim().length > 0
  );
}

function guardRosterSeedActions(
  actions: RosterSeedActions,
  isCurrent?: () => boolean,
): RosterSeedActions {
  if (!isCurrent) {
    return actions;
  }
  return {
    addUserToGroup: (groupId, targetUserId, expectedGroupName) =>
      isCurrent()
        ? actions.addUserToGroup(groupId, targetUserId, expectedGroupName)
        : Promise.resolve(null),
    ensureRosterProfileDocument: (user, names) =>
      isCurrent()
        ? actions.ensureRosterProfileDocument(user, names)
        : Promise.resolve(null),
    loadDirectoryAndGroups: () =>
      isCurrent() ? actions.loadDirectoryAndGroups() : Promise.resolve(null),
    loadGroupMembers: (groupId) =>
      isCurrent() ? actions.loadGroupMembers(groupId) : Promise.resolve(null),
  };
}

export async function attemptPeerRosterSeed(
  actions: RosterSeedActions,
  peerUserId: string,
  peerNickname: string,
  logger: DemoSeedLogger,
  isCurrent?: () => boolean,
): Promise<DemoSeedOutcome> {
  const guardedActions = guardRosterSeedActions(actions, isCurrent);
  // A pane whose peer or active organization changed stops before writing into
  // a stale scope.
  return attemptDemoSeed({
    failure: "Demo peer bootstrap: failed to seed peer roster entry.",
    isCurrent,
    logger,
    seed: () =>
      seedRosterEntry(guardedActions, peerUserId, { nickname: peerNickname }),
  });
}
