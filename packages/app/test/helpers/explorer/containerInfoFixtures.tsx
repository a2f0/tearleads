import type {
  ContainerInfo,
  ContainerNode,
  OrganizationGroupSummary,
} from "@tearleads/client-sdk";
import { type RenderResult, render } from "@testing-library/react";
import {
  type ComponentProps,
  createElement,
  type FormEvent,
  type ReactElement,
} from "react";
import { ExplorerContainerInfoPanel } from "../../../src/mini-apps/explorer/detail/container/ExplorerContainerInfoPanel";
import type { useExplorerContainerInfoGroupShare } from "../../../src/mini-apps/explorer/detail/sharing/containerInfoShareActions";
import { LocalInfoPage } from "./infoPage";

export const TEST_CONTAINER_SHARE_SCOPE = {
  domainScope: {},
  organizationId: "org-1",
  signingFingerprint: "fingerprint-1",
  userId: "user-1",
};

export function createTestContainerGroup(input: {
  current?: boolean;
  groupId: string;
  name: string;
}): OrganizationGroupSummary {
  const isCurrent = input.current ?? true;
  return {
    createdAt: "2026-05-18T00:00:00.000Z",
    currentState: isCurrent
      ? {
          keyEpoch: 1,
          keyFingerprint: `${input.groupId}-key-fingerprint`,
          memberCount: 1,
          stateHash: `${input.groupId}-state`,
          version: 1,
        }
      : null,
    groupId: input.groupId,
    isBuiltin: input.name === "Admins",
    name: input.name,
    nameUnreadable: false,
    organizationId: "org-1",
  };
}

export function createTestContainerSecurity(
  containerKeyEpoch = 1,
): NonNullable<NonNullable<ContainerInfo["remoteInfo"]>["security"]> {
  return {
    currentContainerKeyEpoch: 1,
    currentContainerKeyEpochId: "container-key-epoch-1",
    currentManifestHash: "container-manifest-hash",
    currentManifestHistoryCount: 2,
    currentParentContainerKeyEpochId: null,
    currentReferencedPrincipalCount: 1,
    path: [
      {
        containerId: "container-1",
        containerKeyEpoch,
        containerKeyEpochId: "container-key-epoch-1",
        directGrantCount: 1,
        eventHash: "event-hash-1",
        keyEpochHash: "key-epoch-hash-1",
        keyTargetHash: "key-target-hash-1",
        manifestHash: "container-manifest-hash",
        manifestHistoryCount: 2,
        parentContainerId: null,
        parentManifestHash: null,
        recipientTargetCount: 1,
        referencedPrincipalCount: 1,
        wrapCount: 1,
      },
    ],
    pathLength: 1,
  };
}

export function createTestContainerInfo(
  overrides: Partial<ContainerInfo> = {},
): ContainerInfo {
  return {
    local: {
      createdAt: "2026-05-18T10:00:00.000Z",
      updatedAt: "2026-05-18T11:00:00.000Z",
    },
    remoteInfo: {
      grantRows: [
        {
          accessLevel: "read",
          inherited: false,
          sourceContainerId: "container-1",
          subjectId: "group-1",
          subjectType: "group",
        },
      ],
      grants: [
        {
          accessLevel: "read",
          subjectId: "group-1",
          subjectType: "group",
        },
      ],
      groups: [
        createTestContainerGroup({ groupId: "group-1", name: "Admins" }),
        createTestContainerGroup({ groupId: "group-2", name: "Writers" }),
      ],
      security: createTestContainerSecurity(1),
      syncCursors: [
        {
          label: "Container contents",
          laneId: "container-1",
          laneKind: "container-contents",
          savedAt: "2026-05-18T12:00:00.000Z",
          watermarkId: "watermark-1",
          watermarkUpdatedAt: "2026-05-18T12:01:00.000Z",
        },
      ],
    },
    ...overrides,
  };
}

export type ContainerInfoPanelTestInput = {
  canManageIcon?: boolean;
  containerIcon?: string | null;
  containerId?: string;
  containerSyncStatus?: string | null;
  initialPlace?: ComponentProps<typeof LocalInfoPage>["initialPlace"];
  loadContainerInfo?: (containerId: string) => Promise<ContainerInfo>;
  onOpenGrant?: ComponentProps<
    typeof ExplorerContainerInfoPanel
  >["onOpenGrant"];
  online?: boolean;
  requestAttributionProfileHydration?: ComponentProps<
    typeof ExplorerContainerInfoPanel
  >["requestAttributionProfileHydration"];
  resolveUserLabel?: ComponentProps<
    typeof ExplorerContainerInfoPanel
  >["resolveUserLabel"];
  setContainerIcon?: (
    containerId: string,
    icon: string | null,
  ) => Promise<ContainerNode | null>;
  shareWithGroup?: ComponentProps<
    typeof ExplorerContainerInfoPanel
  >["shareWithGroup"];
};

/** The panel alone, for a test that supplies the route itself. */
export function createContainerInfoPanel(
  input: Omit<ContainerInfoPanelTestInput, "initialPlace">,
): ReactElement {
  return createElement(ExplorerContainerInfoPanel, {
    canManageIcon: input.canManageIcon ?? false,
    containerIcon: input.containerIcon ?? null,
    containerId: input.containerId ?? "container-1",
    containerName: "Documents",
    containerNamesById: new Map([["container-1", "Documents"]]),
    containerSyncStatus: input.containerSyncStatus ?? "synced",
    canShareContainer: true,
    canShareWithPeer: true,
    loadContainerInfo:
      input.loadContainerInfo ?? (async () => createTestContainerInfo()),
    logError: () => undefined,
    onOpenGrant: input.onOpenGrant ?? (() => undefined),
    online: input.online ?? true,
    peerUserId: "peer-user-1",
    primaryDocumentSettings: null,
    requestAttributionProfileHydration:
      input.requestAttributionProfileHydration,
    resolveUserLabel: input.resolveUserLabel,
    setContainerIcon: input.setContainerIcon ?? (async () => null),
    shareWithGroup: input.shareWithGroup ?? (async () => true),
    shareScope: TEST_CONTAINER_SHARE_SCOPE,
    shareWithUser: async () => true,
  });
}

export function createContainerInfoPanelElement({
  initialPlace,
  ...input
}: ContainerInfoPanelTestInput = {}): ReactElement {
  return createElement(
    LocalInfoPage,
    { initialPlace },
    createContainerInfoPanel(input),
  );
}

export function renderContainerInfoPanel(
  input: ContainerInfoPanelTestInput = {},
): RenderResult {
  return render(createContainerInfoPanelElement(input));
}

export function createFormSubmitEvent(): FormEvent<HTMLFormElement> {
  return { preventDefault: () => undefined } as FormEvent<HTMLFormElement>;
}

type GroupShareHookInput = Parameters<
  typeof useExplorerContainerInfoGroupShare
>[0];

export function buildGroupShareHookInput(
  overrides: Partial<GroupShareHookInput> = {},
): GroupShareHookInput {
  return {
    canShareContainer: true,
    shareScope: TEST_CONTAINER_SHARE_SCOPE,
    containerId: "container-1",
    draftShareAccessLevel: "write",
    draftShareGroupId: "group-1",
    isSubmitting: false,
    logError: () => undefined,
    reloadContainerInfo: async () => undefined,
    setSubmitState: () => undefined,
    setPanelError: () => undefined,
    shareWithGroup: async () => true,
    ...overrides,
  };
}
