import type {
  ContainerInfo,
  OrganizationDirectoryAndGroups,
  OrganizationGroupSummary,
} from "@tearleads/client-sdk";
import { useEffect, useRef, useState } from "react";
import {
  commitContainerInfo,
  type LiveOrganizationGroups,
  replaceContainerInfoOrganizationGroups,
} from "./explorerContainerInfoStateHelpers";

const EMPTY_ORGANIZATION_GROUPS: ReadonlyArray<OrganizationGroupSummary> = [];

/**
 * Keeps the info's group names in step with the organization's live projection.
 * Returns the live names, in an object that stays the same, and a failed load of
 * the names for as long as no live names stand in for them.
 */
export function useContainerInfoOrganizationGroups(params: {
  readonly containerId: string;
  readonly containerInfoRef: { current: ContainerInfo | null };
  readonly projection?: OrganizationDirectoryAndGroups | null | undefined;
  readonly revision: number;
  readonly setContainerInfo: (info: ContainerInfo) => void;
  readonly setDraftShareGroupId: (updater: (current: string) => string) => void;
}) {
  const groups =
    params.revision > 0
      ? (params.projection?.groups ?? EMPTY_ORGANIZATION_GROUPS)
      : null;
  const [loadError, setLoadError] = useState<string | null>(null);
  const live = useRef<LiveOrganizationGroups>({
    current: groups,
    setLoadError,
  }).current;
  live.current = groups;
  useEffect(() => {
    if (groups === null) {
      return;
    }
    // These names replace the ones whose load failed, for good.
    setLoadError(null);
    if (!params.containerInfoRef.current) {
      return;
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
    params.setContainerInfo,
    params.setDraftShareGroupId,
  ]);
  return [live, groups === null ? loadError : null] as const;
}
