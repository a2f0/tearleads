import type { ContainerNode } from "@tearleads/client-sdk";
import {
  classifyDatabaseFailure,
  retryWhileDatabaseBusy,
} from "@tearleads/client-sdk/sqlite";
import { KeyingVerificationError } from "@tearleads/crypto";
import type { PaneSide } from "../shell/pane/dual-pane";

// Demo-only root-share seeding. After Peer 1 admits Peer 2 onto Peer 1's
// personal organization roster, Peer 1 grants Peer 2 read-only access to Peer 1's
// personal root container so Peer 2 can browse Peer 1's vault immediately in the
// side-by-side demo. Kept pure and retryable so the gate, idempotency check,
// and busy-database handling are unit-testable apart from React effects.

interface DemoPeerRootShareSeedGate {
  readonly canWrite: boolean;
  readonly isAuthenticated: boolean;
  readonly isPersonalOrganization: boolean;
  readonly peerUserId: string | null;
  readonly rootContainerId: string | null;
  readonly rootReady: boolean;
  readonly rosterSettled: boolean;
  readonly side: PaneSide;
}

export function shouldAttemptRootShareSeed(
  gate: DemoPeerRootShareSeedGate,
): boolean {
  return (
    gate.side === "left" &&
    gate.canWrite &&
    gate.isAuthenticated &&
    gate.isPersonalOrganization &&
    gate.rosterSettled &&
    gate.rootReady &&
    (gate.rootContainerId ?? "").trim().length > 0 &&
    (gate.peerUserId ?? "").trim().length > 0
  );
}

/**
 * Whether the pane's container store has hydrated the personal organization's
 * remote-backed root container so a container share can plan against it.
 */
export function hasReadyPersonalRootContainer(input: {
  readonly nodes: ReadonlyArray<
    Pick<
      ContainerNode,
      "id" | "metadataDocumentId" | "organizationId" | "parentId"
    >
  >;
  readonly organizationId: string | null;
  readonly ready: boolean;
  readonly rootContainerId: string | null;
}): boolean {
  if (!input.ready || !input.organizationId || !input.rootContainerId) {
    return false;
  }
  return input.nodes.some(
    (node) =>
      node.id === input.rootContainerId &&
      node.organizationId === input.organizationId &&
      node.parentId === null &&
      typeof node.metadataDocumentId === "string" &&
      node.metadataDocumentId.length > 0,
  );
}

export interface RootContainerGrant {
  readonly subjectId: string;
  readonly subjectType: "group" | "user";
}

/**
 * Whether the peer already holds any direct user grant on the container.
 * Checking any access level avoids downgrading a user who was later promoted
 * to write or admin on Peer 1's root.
 */
export function hasDirectUserGrant(
  grants: ReadonlyArray<RootContainerGrant>,
  peerUserId: string,
): boolean {
  return grants.some(
    (grant) => grant.subjectType === "user" && grant.subjectId === peerUserId,
  );
}

export type PeerRootShareSeedOutcome = "settled" | "unsettled" | "busy";

export interface PeerRootShareSeedActions {
  readonly loadContainerInfo: (containerId: string) => Promise<{
    readonly remoteInfo: {
      readonly grants: ReadonlyArray<RootContainerGrant>;
    } | null;
  } | null>;
  readonly shareWithUser: (
    containerId: string,
    targetUserId: string,
    accessLevel: "read",
  ) => Promise<boolean>;
}

function guardRootShareSeedActions(
  actions: PeerRootShareSeedActions,
  isCurrent?: () => boolean,
): PeerRootShareSeedActions {
  if (!isCurrent) {
    return actions;
  }
  return {
    loadContainerInfo: (containerId) =>
      isCurrent()
        ? actions.loadContainerInfo(containerId)
        : Promise.resolve(null),
    shareWithUser: (containerId, targetUserId, accessLevel) =>
      isCurrent()
        ? actions.shareWithUser(containerId, targetUserId, accessLevel)
        : Promise.resolve(false),
  };
}

async function seedPeerRootReadGrant(
  actions: PeerRootShareSeedActions,
  rootContainerId: string,
  peerUserId: string,
): Promise<boolean> {
  const info = await actions.loadContainerInfo(rootContainerId);
  const remoteInfo = info?.remoteInfo ?? null;
  if (!remoteInfo) {
    return false;
  }
  if (hasDirectUserGrant(remoteInfo.grants, peerUserId)) {
    return true;
  }
  return actions.shareWithUser(rootContainerId, peerUserId, "read");
}

export async function attemptPeerRootShareSeed(
  actions: PeerRootShareSeedActions,
  rootContainerId: string,
  peerUserId: string,
  logger: {
    readonly log: (message: string) => void;
    readonly logError: (message: string, error: unknown) => void;
  },
  isCurrent?: () => boolean,
): Promise<PeerRootShareSeedOutcome> {
  const guardedActions = guardRootShareSeedActions(actions, isCurrent);
  try {
    const settled = await retryWhileDatabaseBusy(
      () => seedPeerRootReadGrant(guardedActions, rootContainerId, peerUserId),
      { isCurrent },
    );
    return settled ? "settled" : "unsettled";
  } catch (error) {
    if (error instanceof KeyingVerificationError) {
      throw error;
    }
    const message =
      "Demo peer bootstrap: failed to share Peer 1 root with Peer 2.";
    // A refusal behind another tab's transaction is retried, not reported.
    if (classifyDatabaseFailure(error) === "busy") {
      logger.log(`${message} The database is busy in another tab.`);
      return "busy";
    }
    logger.logError(message, error);
    return "unsettled";
  }
}
