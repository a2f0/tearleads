import type {
  ContainerInfo,
  OrganizationDirectoryAndGroups,
  OrganizationGroupSummary,
} from "@tearleads/client-sdk";
import { useEffect, useRef } from "react";
import {
  commitContainerInfo,
  type LiveOrganizationGroups,
  replaceContainerInfoOrganizationGroups,
} from "./explorerContainerInfoStateHelpers";

const EMPTY_ORGANIZATION_GROUPS: ReadonlyArray<OrganizationGroupSummary> = [];

/**
 * Keeps the info's group names in step with the organization's live projection,
 * and clears the error left by a failed load of the names they replace.
 */
export function useContainerInfoOrganizationGroups(params: {
  readonly containerId: string;
  readonly containerInfoRef: { current: ContainerInfo | null };
  readonly projection?: OrganizationDirectoryAndGroups | null | undefined;
  readonly revision: number;
  readonly setContainerInfoError: (error: string | null) => void;
  readonly setContainerInfo: (info: ContainerInfo) => void;
  readonly setDraftShareGroupId: (updater: (current: string) => string) => void;
}) {
  const groups =
    params.revision > 0
      ? (params.projection?.groups ?? EMPTY_ORGANIZATION_GROUPS)
      : null;
  const live = useRef<LiveOrganizationGroups>({
    current: groups,
    loadFailed: false,
  }).current;
  live.current = groups;
  useEffect(() => {
    if (groups === null || !params.containerInfoRef.current) {
      return;
    }
    if (live.loadFailed) {
      // These names replace the ones whose load failed.
      live.loadFailed = false;
      params.setContainerInfoError(null);
    }
    commitContainerInfo({
      containerId: params.containerId,
      containerInfoRef: params.containerInfoRef,
      info: replaceContainerInfoOrganizationGroups(
        params.containerInfoRef.current,
        groups,
      ),
      setContainerInfo: params.setContainerInfo,
      setDraftShareGroupId: params.setDraftShareGroupId,
    });
  }, [
    groups,
    params.containerId,
    params.containerInfoRef,
    live,
    params.setContainerInfo,
    params.setContainerInfoError,
    params.setDraftShareGroupId,
  ]);
  return live;
}
