import { mock, spyOn } from "bun:test";
import {
  deriveOrganizationRosterProfileContainerSystemSlot,
  type OrganizationDirectoryAndGroups,
  type OrganizationDirectoryUser,
} from "@tearleads/client-sdk";
import { cleanup } from "@testing-library/react";
import type { RuntimeSnapshot } from "../../../src/providers/sdk/TearleadsProvider";
import * as TearleadsProvider from "../../../src/providers/sdk/TearleadsProvider";
import * as DeviceFirstProvider from "../../../src/stores/device-first/DeviceFirstProvider";

const ATTRIBUTION_TEST_ORG_ID = "00000000-0000-4000-8000-000000000001";
export const ATTRIBUTION_OTHER_ORG_ID = "00000000-0000-4000-8000-000000000002";
const ATTRIBUTION_ROOT_CONTAINER_ID = "root-container-id";

export function deriveAttributionTestRosterSlot() {
  return deriveOrganizationRosterProfileContainerSystemSlot({
    organizationId: ATTRIBUTION_TEST_ORG_ID,
  });
}

export function createAttributionRosterUser(
  index: number,
  status: "active" | "disabled" = "active",
): OrganizationDirectoryUser {
  const userId = `profile-user-${index}`;
  const disabled = status === "disabled";
  return {
    createdAt: "2026-05-20T12:00:00.000Z",
    disabledAt: disabled ? "2026-05-21T12:00:00.000Z" : null,
    disabledByUserId: disabled ? "viewer-user-id" : null,
    twoFactorRequired: false,
    encapsulationKeyFingerprint: `encapsulation-${userId}`,
    isPersonalOrganizationOwner: false,
    isSelf: false,
    joinedAt: "2026-05-20T12:00:00.000Z",
    leaveRequest: null,
    profileDocumentId: `profile-${index}`,
    signingKeyFingerprint: `signing-${userId}`,
    status,
    updatedAt: "2026-05-20T12:00:00.000Z",
    userId,
  };
}

export function createAttributionDirectoryProjection(
  users: ReadonlyArray<OrganizationDirectoryUser>,
  options: { cursor?: string; organizationId?: string } = {},
): OrganizationDirectoryAndGroups {
  return {
    directory: {
      currentUser: { isOrgAdmin: true },
      organizationId: options.organizationId ?? ATTRIBUTION_TEST_ORG_ID,
      profileDocumentId: null,
      users: [...users],
    },
    groups: [],
    memberGroupId: "members-group-id",
    readModelCursor: options.cursor ?? "cursor-1",
  };
}

export function createAttributionRuntimeSnapshot(
  options: {
    containerId?: string;
    domainScope?: object;
    organizationId?: string;
    syncPrerequisitesReady?: boolean;
  } = {},
): RuntimeSnapshot {
  const syncPrerequisitesReady = options.syncPrerequisitesReady ?? true;
  return {
    auth: {
      authToken: "token",
      isAuthenticated: true,
      organizationId: options.organizationId ?? ATTRIBUTION_TEST_ORG_ID,
      userId: "viewer-user-id",
    },
    crypto: {
      encapsulationKeyPair: syncPrerequisitesReady ? {} : null,
      signingFingerprint: "viewer-signing-fingerprint",
      signingKeyPair: {},
    },
    infra: { dbStatus: "ready" },
    state: {
      containerId: options.containerId ?? ATTRIBUTION_ROOT_CONTAINER_ID,
      domainScope: options.domainScope ?? {},
      online: syncPrerequisitesReady,
    },
  } as unknown as RuntimeSnapshot;
}

export function installAttributionHydrationHarness(options: {
  initiallyReady?: boolean;
  remoteSync?: (documentId: string) => Promise<boolean>;
  rosterProfileSystemSlot: string;
}) {
  const logged: string[] = [];
  const reported: unknown[] = [];
  const requestRemoteSyncAndWait = mock(
    options.remoteSync ?? (async () => true),
  );
  const findLocalIdByDocumentId = mock(async () => null);
  const open = mock((input: { documentId?: string | null }) => ({
    requestRemoteSyncAndWait: () =>
      requestRemoteSyncAndWait(input.documentId ?? ""),
  }));
  const tearleads = {
    documents: { findLocalIdByDocumentId, open },
    log: (message: string) => logged.push(message),
    logError: (_message: string, error: unknown) => reported.push(error),
  } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>;

  const initiallyReady = options.initiallyReady ?? true;
  const rosterNode = {
    id: "roster-profile-container",
    organizationId: ATTRIBUTION_TEST_ORG_ID,
    parentId: ATTRIBUTION_ROOT_CONTAINER_ID,
    systemSlot: options.rosterProfileSystemSlot,
  };
  let containerAvailable = initiallyReady;
  let snapshot = {
    nodes: containerAvailable ? [rosterNode] : [],
    ready: initiallyReady,
  };
  const listeners = new Set<() => void>();
  const ensureSystemContainer = mock(() =>
    Promise.resolve(
      snapshot.ready && containerAvailable
        ? { id: "roster-profile-container" }
        : null,
    ),
  );
  const containerStore = {
    ensureSystemContainer,
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as ReturnType<
    typeof DeviceFirstProvider.useDeviceFirstContainerContents
  >["containerStore"];

  const useTearleadsSpy = spyOn(
    TearleadsProvider,
    "useTearleads",
  ).mockImplementation(() => tearleads);
  const useDeviceFirstSpy = spyOn(
    DeviceFirstProvider,
    "useDeviceFirstContainerContents",
  ).mockImplementation(
    () =>
      ({ containerStore }) as unknown as ReturnType<
        typeof DeviceFirstProvider.useDeviceFirstContainerContents
      >,
  );

  return {
    containers: {
      containerStore,
      ensureSystemContainer,
      setContainerAvailable(available: boolean) {
        containerAvailable = available;
        snapshot = { ...snapshot, nodes: available ? [rosterNode] : [] };
        for (const listener of listeners) listener();
      },
      setReady(ready: boolean) {
        containerAvailable = ready;
        snapshot = { nodes: ready ? [rosterNode] : [], ready };
        for (const listener of listeners) listener();
      },
    },
    logged,
    open,
    reported,
    requestRemoteSyncAndWait,
    restore() {
      cleanup();
      useDeviceFirstSpy.mockRestore();
      useTearleadsSpy.mockRestore();
    },
  };
}
