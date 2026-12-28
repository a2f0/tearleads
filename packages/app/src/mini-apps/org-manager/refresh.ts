import type {
  OrganizationDirectory,
  OrganizationGroupMutationResult,
  OrganizationGroupSummary,
} from "@tearleads/client-sdk";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";
import type { OrgManagerView } from "./routes";

export type OrgManagerResource =
  | "dataUsage"
  | "directory"
  | "grants"
  | "groupDetails"
  | "organizationPolicyHistory"
  | "userDetail";

export type OrgManagerRequestKind =
  | OrgManagerResource
  | "groupHistoryPage"
  | "organizationHistoryPage"
  | "organizationPolicyHistoryLive"
  | "organizationPolicyHistoryLocal"
  | "refresh";

export interface PolicyHistoryRefreshOptions extends RefreshBehaviorOptions {
  /**
   * True for quiet live catch-ups (cursor advance, reconnect) that merge the
   * newest page without cancelling an in-flight older-page pagination read.
   */
  readonly preservePagination?: boolean;
}

export type DirectoryRefreshOptions = {
  afterMutation?: boolean;
  /** The read model the mutation already reconciled after it committed. */
  mutationResult?: Pick<
    OrganizationGroupMutationResult,
    "directoryAndGroups"
  > | null;
  clearError?: boolean;
  localOnly?: boolean;
  manageLoading?: boolean;
  skipNextGroupDetailsEffect?: boolean;
};

export interface GroupDetailsEffectKey {
  readonly groupId: string | null;
  readonly stateHash: string | null;
}

export type DirectoryRefreshResult =
  | {
      didLoad: false;
      groupId: string | null;
    }
  | {
      didLoad: true;
      directory: OrganizationDirectory;
      groupId: string | null;
      groups: ReadonlyArray<OrganizationGroupSummary>;
    };

export type GroupDetailsRefreshOptions = {
  clearError?: boolean;
  beforeVersion?: number;
  manageLoading?: boolean;
};

export type DataUsageRefreshOptions = {
  clearError?: boolean;
  localOnly?: boolean;
  manageLoading?: boolean;
};

export type RefreshBehaviorOptions = {
  clearError?: boolean;
  manageLoading?: boolean;
};

export interface OrgManagerVisibleRefreshInput {
  getSelectedGroupId: () => string | null;
  getSelectedUserId: () => string | null;
  /** False once a newer refresh or another organization took its place. */
  isCurrentRequest: () => boolean;
  refreshDataUsage: (options?: DataUsageRefreshOptions) => Promise<void>;
  refreshDirectoryAndGroups: (
    options?: DirectoryRefreshOptions,
  ) => Promise<DirectoryRefreshResult>;
  refreshGrants: (options?: RefreshBehaviorOptions) => Promise<void>;
  refreshOrganizationPolicyHistory: (
    options?: RefreshBehaviorOptions,
  ) => Promise<void>;
  refreshSelectedGroupDetails: (
    groupId: string | null,
    options?: GroupDetailsRefreshOptions,
  ) => Promise<void>;
  refreshSelectedUserDetail: (
    userId: string | null,
    options?: GroupDetailsRefreshOptions,
  ) => Promise<void>;
  view: OrgManagerView;
}

/** Refreshes the shared roster projection and only the currently visible view. */
export async function refreshOrgManagerVisibleData(
  input: OrgManagerVisibleRefreshInput,
): Promise<void> {
  await input.refreshDirectoryAndGroups({
    clearError: false,
    manageLoading: false,
    ...(input.view === "groups" ? { skipNextGroupDetailsEffect: true } : {}),
  });

  if (!input.isCurrentRequest()) {
    return;
  }

  const detailOptions = { clearError: false } as const;
  const viewOptions = { clearError: false, manageLoading: false } as const;
  // A no-op shared reconcile can still leave the visible detail stale, so a
  // manual refresh intentionally reloads that view-specific data.
  switch (input.view) {
    case "directory":
      await input.refreshSelectedUserDetail(
        input.getSelectedUserId(),
        detailOptions,
      );
      break;
    case "groups": {
      // Ask which group is open now. The directory's result names none when a
      // background read overtook it, and that would empty the open group.
      const groupId = input.getSelectedGroupId();
      await Promise.all([
        input.refreshSelectedGroupDetails(groupId, detailOptions),
        ...(groupId ? [input.refreshGrants(viewOptions)] : []),
      ]);
      break;
    }
    case "grants":
      await input.refreshGrants(viewOptions);
      break;
    case "organization":
      await input.refreshOrganizationPolicyHistory(viewOptions);
      break;
    case "usage":
      await input.refreshDataUsage(viewOptions);
      break;
    case "billing":
    case "menu":
      break;
  }
}

export function setUnknownError(
  setError: (error: string | null) => void,
  error: unknown,
) {
  setError(unknownErrorMessage(error));
}

export function getRefreshBehavior(options: RefreshBehaviorOptions) {
  return {
    shouldClearError: options.clearError ?? true,
    shouldManageLoading: options.manageLoading ?? true,
  };
}

export function clearErrorIfRequested(
  shouldClearError: boolean,
  setError: (error: string | null) => void,
) {
  if (shouldClearError) {
    setError(null);
  }
}

export interface OrgManagerRequestGuard {
  (kind: OrgManagerRequestKind): () => boolean;
  readonly consumeManagedLoading?: (kind: OrgManagerRequestKind) => boolean;
  readonly markManagedLoading?: (kind: OrgManagerRequestKind) => void;
}

export function beginManagedLoading(
  beginRequest: OrgManagerRequestGuard,
  setLoading: ((loading: boolean) => void) | undefined,
  kind: OrgManagerRequestKind,
  shouldManageLoading: boolean,
): () => void {
  if (setLoading && shouldManageLoading) {
    beginRequest.markManagedLoading?.(kind);
    setLoading(true);
  }
  return () => {
    if (!setLoading) {
      return;
    }
    const inheritedManagedLoading =
      beginRequest.consumeManagedLoading?.(kind) ?? false;
    if (shouldManageLoading || inheritedManagedLoading) {
      setLoading(false);
    }
  };
}

interface ScopedRefresherInput<Result> {
  readonly apply: (result: Result) => void;
  readonly beginRequest: OrgManagerRequestGuard;
  readonly load: (() => Promise<Result>) | null;
  readonly onError?: (error: unknown) => void;
  readonly onSettled?: () => void;
  readonly onUnavailable?: () => void;
  readonly options?: RefreshBehaviorOptions;
  readonly requestKind: OrgManagerRequestKind;
  readonly setError: (error: string | null) => void;
  readonly setLoading?: (loading: boolean) => void;
}

function reportRefreshError<Result>(
  input: ScopedRefresherInput<Result>,
  error: unknown,
): void {
  if (input.onError) {
    input.onError(error);
  } else {
    setUnknownError(input.setError, error);
  }
}

export async function runScopedRefresher<Result>(
  input: ScopedRefresherInput<Result>,
): Promise<void> {
  const isCurrentRequest = input.beginRequest(input.requestKind);
  // A multi-step refresh may resume after its view has unmounted. Refuse
  // the next load as well as its eventual state updates in that case.
  if (!isCurrentRequest()) {
    return;
  }
  if (input.load === null) {
    beginManagedLoading(
      input.beginRequest,
      input.setLoading,
      input.requestKind,
      false,
    )();
    input.onUnavailable?.();
    return;
  }

  const { shouldClearError, shouldManageLoading } = getRefreshBehavior(
    input.options ?? {},
  );
  const releaseLoading = beginManagedLoading(
    input.beginRequest,
    input.setLoading,
    input.requestKind,
    shouldManageLoading,
  );
  clearErrorIfRequested(shouldClearError, input.setError);

  try {
    const result = await input.load();
    if (isCurrentRequest()) {
      input.apply(result);
    }
  } catch (error) {
    if (isCurrentRequest()) {
      reportRefreshError(input, error);
    }
  } finally {
    if (isCurrentRequest()) {
      releaseLoading();
      input.onSettled?.();
    }
  }
}

export function directoryLoadOptions({
  afterMutation,
  localOnly,
  mutationResult,
  skipNextGroupDetailsEffect,
}: DirectoryRefreshOptions): Pick<
  DirectoryRefreshOptions,
  | "afterMutation"
  | "localOnly"
  | "mutationResult"
  | "skipNextGroupDetailsEffect"
> {
  return {
    ...(afterMutation === undefined ? {} : { afterMutation }),
    ...(localOnly === undefined ? {} : { localOnly }),
    ...(mutationResult ? { mutationResult } : {}),
    ...(skipNextGroupDetailsEffect === undefined
      ? {}
      : { skipNextGroupDetailsEffect }),
  };
}

type DirectoryLoad = () => Promise<
  OrganizationGroupMutationResult["directoryAndGroups"]
>;

interface DirectoryLoadActions {
  readonly loadDirectoryAndGroups: DirectoryLoad;
  readonly loadDirectoryAndGroupsAfterMutation: DirectoryLoad;
}

/** A mutation that already reconciled the read model after its commit hands
 * that result over; reading it again would only return an empty delta. A
 * declined reconcile (`undefined`) still takes the after-mutation read. */
export async function loadAfterOptionalMutation(
  actions: DirectoryLoadActions,
  options: Pick<DirectoryRefreshOptions, "afterMutation" | "mutationResult">,
): ReturnType<DirectoryLoad> {
  const reconciled = options.afterMutation
    ? options.mutationResult?.directoryAndGroups
    : undefined;
  if (reconciled !== undefined) return reconciled;
  return options.afterMutation
    ? actions.loadDirectoryAndGroupsAfterMutation()
    : actions.loadDirectoryAndGroups();
}
