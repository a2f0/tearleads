import { mock, spyOn } from "bun:test";
import {
  type DocumentList,
  type DocumentSummary,
  getRosterProfileDocumentLocalId,
  type OrganizationDirectoryAndGroups,
  type OrganizationDirectoryUser,
  type PersistedDocumentListener,
} from "@tearleads/client-sdk";
import { renderHook } from "@testing-library/react";
import { useExplorerAttributionUserLabels } from "../../../src/mini-apps/explorer/hooks/useExplorerAttributionUserLabels";
import type { RuntimeSnapshot } from "../../../src/providers/sdk/TearleadsProvider";
import * as TearleadsProvider from "../../../src/providers/sdk/TearleadsProvider";

export const ATTRIBUTION_ORG_ID = "00000000-0000-4000-8000-000000000001";
export const ATTRIBUTION_USER_ID = "00000000-0000-4000-8000-000000000002";
export const ATTRIBUTION_PROFILE_ID = "00000000-0000-4000-8000-000000000003";
export const ATTRIBUTION_SECOND_PROFILE_ID =
  "00000000-0000-4000-8000-000000000004";

const DEFAULT_TIMESTAMP = "2026-05-20T12:00:00.000Z";

export function createAttributionRosterUser(input: {
  profileDocumentId: string | null;
  status?: "active" | "disabled" | undefined;
  timestamp?: string | undefined;
  updatedAt?: string | undefined;
  userId?: string | undefined;
}): OrganizationDirectoryUser {
  const userId = input.userId ?? ATTRIBUTION_USER_ID;
  const status = input.status ?? "active";
  const timestamp = input.timestamp ?? DEFAULT_TIMESTAMP;
  const updatedAt = input.updatedAt ?? timestamp;
  const isDisabled = status === "disabled";
  return {
    userId,
    status,
    profileDocumentId: input.profileDocumentId,
    signingKeyFingerprint: `signing-${userId}`,
    encapsulationKeyFingerprint: `encapsulation-${userId}`,
    isPersonalOrganizationOwner: false,
    isSelf: false,
    twoFactorRequired: false,
    leaveRequest: null,
    disabledAt: isDisabled ? updatedAt : null,
    disabledByUserId: isDisabled ? "admin-user-id" : null,
    createdAt: timestamp,
    joinedAt: timestamp,
    updatedAt,
  };
}

export function createAttributionProjection(input: {
  cursor?: string | undefined;
  groups?: OrganizationDirectoryAndGroups["groups"] | undefined;
  isOrgAdmin?: boolean | undefined;
  memberGroupId?: string | undefined;
  organizationId?: string | undefined;
  users: ReadonlyArray<OrganizationDirectoryUser>;
}): OrganizationDirectoryAndGroups {
  return {
    directory: {
      currentUser: { isOrgAdmin: input.isOrgAdmin ?? true },
      organizationId: input.organizationId ?? ATTRIBUTION_ORG_ID,
      profileDocumentId: null,
      users: [...input.users],
    },
    groups: input.groups ? [...input.groups] : [],
    memberGroupId: input.memberGroupId ?? "members-group-id",
    readModelCursor: input.cursor ?? "cursor-1",
  };
}

export function createAttributionRuntimeSnapshot(input?: {
  dbStatus?: string | undefined;
  domainScope?: object | undefined;
  isAuthenticated?: boolean | undefined;
  organizationId?: string | undefined;
  userId?: string | undefined;
}): RuntimeSnapshot {
  return {
    auth: {
      authToken: "token",
      isAuthenticated: input?.isAuthenticated ?? true,
      organizationId: input?.organizationId ?? ATTRIBUTION_ORG_ID,
      userId: input?.userId ?? "viewer-user-id",
    },
    infra: { dbStatus: input?.dbStatus ?? "ready" },
    state: { domainScope: input?.domainScope ?? {} },
  } as unknown as RuntimeSnapshot;
}

export function createAttributionProfileDocument(input: {
  containerId?: string | undefined;
  id?: string | undefined;
  organizationId?: string | undefined;
  profileDocumentId: string;
  title: string;
  updatedAt?: string | undefined;
  userId?: string | undefined;
}): DocumentSummary {
  const organizationId = input.organizationId ?? ATTRIBUTION_ORG_ID;
  const userId = input.userId ?? ATTRIBUTION_USER_ID;
  return {
    containerId: input.containerId ?? "local-profile-container",
    documentId: input.profileDocumentId,
    documentKind: "contact",
    id: input.id ?? getRosterProfileDocumentLocalId({ organizationId, userId }),
    title: input.title,
    updatedAt: input.updatedAt ?? DEFAULT_TIMESTAMP,
  };
}

export function createAttributionProfileDocumentList(
  rows: ReadonlyArray<DocumentSummary>,
): DocumentList {
  return { rows: [...rows], totalCount: rows.length };
}

export function createAttributionTearleadsHarness(input?: {
  listDocuments?: (() => Promise<DocumentList>) | undefined;
  loadLocalDirectoryAndGroups?:
    | (() => Promise<OrganizationDirectoryAndGroups | null>)
    | undefined;
  rows?: ReadonlyArray<DocumentSummary> | undefined;
}) {
  let rows = input?.rows ?? [];
  const listeners = new Set<PersistedDocumentListener>();
  const requestSync = mock(() => undefined);
  const open = mock(() => ({ requestSync }));
  const list = mock(
    input?.listDocuments ??
      (() => Promise.resolve({ rows, totalCount: rows.length })),
  );
  const subscribe = mock((listener: PersistedDocumentListener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  const loadLocalDirectoryAndGroups = mock(
    input?.loadLocalDirectoryAndGroups ?? (() => Promise.resolve(null)),
  );
  const loadDirectoryAndGroups = mock(() => Promise.resolve(null));
  const logError = mock(() => undefined);
  const tearleads = {
    documents: { list, open, subscribe },
    logError,
    organizations: {
      loadDirectoryAndGroups,
      loadLocalDirectoryAndGroups,
    },
  } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>;

  return {
    emit(document: DocumentSummary) {
      rows = [...rows.filter((row) => row.id !== document.id), document];
      for (const listener of listeners) {
        listener(document, { placementChanged: false });
      }
    },
    list,
    loadDirectoryAndGroups,
    loadLocalDirectoryAndGroups,
    logError,
    open,
    requestSync,
    subscribe,
    tearleads,
  };
}

export async function withMockedTearleads<T>(
  tearleads: ReturnType<typeof TearleadsProvider.useTearleads>,
  run: () => Promise<T> | T,
): Promise<T> {
  const spy = spyOn(TearleadsProvider, "useTearleads").mockImplementation(
    () => tearleads,
  );
  try {
    return await run();
  } finally {
    spy.mockRestore();
  }
}

export interface AttributionLabelsHookProps {
  appData: RuntimeSnapshot;
  enabled?: boolean | undefined;
  projection: OrganizationDirectoryAndGroups | null;
  revision: number;
}

export function renderAttributionLabelsHook(
  initial: AttributionLabelsHookProps,
) {
  let current = initial;
  const view = renderHook(
    (props: AttributionLabelsHookProps) =>
      useExplorerAttributionUserLabels({
        appData: props.appData,
        enabled: props.enabled ?? true,
        readModelProjection: props.projection,
        readModelRevision: props.revision,
      }),
    { initialProps: current },
  );
  return {
    ...view,
    update(patch: Partial<AttributionLabelsHookProps>) {
      current = { ...current, ...patch };
      view.rerender(current);
    },
  };
}
