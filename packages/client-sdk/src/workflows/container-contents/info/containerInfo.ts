import type {
  ContainerAccessLevel,
  ContainerGrantSubjectType,
} from "@tearleads/crypto";
import { isPlainObject } from "@tearleads/validators/isPlainObject";
import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import {
  readRecordNullableString,
  readRecordString,
  readRecordValue,
} from "../../../data/shared/recordReaders";
import type { ExecSql } from "../../../data/sqlite/sqlExec";
import type { OrganizationGroupSummary } from "../../organizations/readModel/types";

interface ContainerInfoManifestState {
  readonly containerId: string;
  readonly directGrants: ReadonlyArray<ContainerInfoGrant>;
  readonly eventHash: string;
  readonly parentContainerId: string | null;
  readonly parentManifestHash: string | null;
  readonly referencedPrincipalCount: number;
}

function isContainerAccessLevel(value: unknown): value is ContainerAccessLevel {
  return value === "admin" || value === "read" || value === "write";
}

function isContainerGrantSubjectType(
  value: unknown,
): value is ContainerGrantSubjectType {
  return value === "group" || value === "user";
}

function readContainerState(
  bundle: ContainerWriterProjectionResponse["path"][number],
): ContainerInfoManifestState {
  const label = "Container manifest state";
  const record = bundle.state;
  if (!isPlainObject(record)) {
    throw new Error(`${label} must be an object`);
  }
  const rawGrants = readRecordValue(record, "directGrants");
  if (!Array.isArray(rawGrants)) {
    throw new Error(`${label}.directGrants must be an array`);
  }
  const directGrants = rawGrants.map((grant, index) => {
    const grantLabel = `${label}.directGrants[${index}]`;
    if (!isPlainObject(grant)) {
      throw new Error(`${grantLabel} must be an object`);
    }
    const accessLevel = readRecordValue(grant, "accessLevel");
    const subjectType = readRecordValue(grant, "subjectType");
    if (!isContainerAccessLevel(accessLevel)) {
      throw new Error(`${grantLabel}.accessLevel is invalid`);
    }
    if (!isContainerGrantSubjectType(subjectType)) {
      throw new Error(`${grantLabel}.subjectType is invalid`);
    }
    return {
      accessLevel,
      subjectId: readRecordString(grant, "subjectId", grantLabel),
      subjectType,
    };
  });
  const rawRefs = readRecordValue(record, "referencedPrincipalHeads");
  if (!Array.isArray(rawRefs)) {
    throw new Error(`${label}.referencedPrincipalHeads must be an array`);
  }
  return {
    containerId: readRecordString(record, "containerId", label),
    directGrants,
    eventHash: readRecordString(record, "eventHash", label),
    parentContainerId: readRecordNullableString(
      record,
      "parentContainerId",
      label,
    ),
    parentManifestHash: readRecordNullableString(
      record,
      "parentManifestHash",
      label,
    ),
    referencedPrincipalCount: rawRefs.length,
  };
}

function getTargetContainerContext(
  projection: ContainerWriterProjectionResponse,
): {
  readonly manifest: ContainerWriterProjectionResponse["path"][number];
  readonly kek: ContainerWriterProjectionResponse["containerKeks"][number];
} {
  if (projection.path.length !== projection.containerKeks.length) {
    throw new Error("Container projection path and KEKs are inconsistent");
  }
  const manifest = projection.path.at(-1);
  const kek = projection.containerKeks.at(-1);
  if (!manifest || !kek) {
    throw new Error("Container projection is empty");
  }
  const state = readContainerState(manifest);
  if (state.containerId !== projection.containerId) {
    throw new Error("Container projection target is inconsistent");
  }
  if (kek.containerId !== projection.containerId) {
    throw new Error("Container KEK target is inconsistent");
  }
  if (kek.accessManifestHash !== manifest.manifestHash) {
    throw new Error("Container KEK is stale");
  }
  return { manifest, kek };
}

export type ContainerShareAccessLevel = ContainerAccessLevel;

export interface ContainerInfoGrant {
  accessLevel: ContainerAccessLevel;
  subjectId: string;
  subjectType: ContainerGrantSubjectType;
}

export interface ContainerInfoGrantRow extends ContainerInfoGrant {
  inherited: boolean;
  sourceContainerId: string;
}

export interface ContainerInfoSyncCursor {
  label: string;
  laneId: string;
  laneKind: string;
  savedAt: string | null;
  watermarkId: string | null;
  watermarkUpdatedAt: string | null;
}

export interface ContainerInfoPathEntry {
  containerId: string;
  containerKeyEpoch: number;
  containerKeyEpochId: string;
  directGrantCount: number;
  eventHash: string;
  keyEpochHash: string;
  keyTargetHash: string;
  manifestHash: string;
  manifestHistoryCount: number;
  parentContainerId: string | null;
  parentManifestHash: string | null;
  recipientTargetCount: number;
  referencedPrincipalCount: number;
  wrapCount: number;
}

export interface ContainerInfoSecurityDetails {
  currentContainerKeyEpoch: number;
  currentContainerKeyEpochId: string;
  currentManifestHash: string;
  currentManifestHistoryCount: number;
  currentParentContainerKeyEpochId: string | null;
  currentReferencedPrincipalCount: number;
  path: ContainerInfoPathEntry[];
  pathLength: number;
}

export interface ContainerInfoRemoteDetails {
  grantRows: ContainerInfoGrantRow[];
  grants: ContainerInfoGrant[];
  groups: OrganizationGroupSummary[];
  security?: ContainerInfoSecurityDetails;
  syncCursors: ContainerInfoSyncCursor[];
}

export interface ContainerInfoLocalDetails {
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ContainerInfo {
  local: ContainerInfoLocalDetails;
  remoteInfo: ContainerInfoRemoteDetails | null;
}

interface ContainerInfoApi {
  getContainerWriterProjection: (
    containerId: string,
  ) => Promise<ContainerWriterProjectionResponse | null>;
}

export type ContainerInfoRemoteMode = "always" | "if-synced" | "never";

export interface LocalContainerInfoRecord {
  hasSyncedContainer: boolean;
  localCreatedAt: string | null;
  localUpdatedAt: string | null;
  organizationId: string | null;
  parentId: string | null;
}

const CONTAINER_PARENT_LANE = "container_parent";
const CONTAINER_DOCUMENTS_LANE = "container_documents";

function parentLaneId(parentId: string | null): string {
  return parentId === null ? "root" : `parent:${parentId}`;
}

function sortContainerInfoGrants<T extends ContainerInfoGrant>(
  grants: readonly T[],
): T[] {
  return [...grants].sort((left, right) =>
    `${left.subjectType}:${left.subjectId}`.localeCompare(
      `${right.subjectType}:${right.subjectId}`,
    ),
  );
}

function toContainerInfoGrant(grant: ContainerInfoGrant): ContainerInfoGrant {
  return {
    accessLevel: grant.accessLevel,
    subjectId: grant.subjectId,
    subjectType: grant.subjectType,
  };
}

function getContainerInfoGrantRows(
  projection: ContainerWriterProjectionResponse,
): ContainerInfoGrantRow[] {
  const rows = projection.path.flatMap((bundle) => {
    const state = readContainerState(bundle);

    return state.directGrants.map((grant) => ({
      ...toContainerInfoGrant(grant),
      inherited: state.containerId !== projection.containerId,
      sourceContainerId: state.containerId,
    }));
  });

  return sortContainerInfoGrants(rows);
}

function getContainerInfoPathEntries(
  projection: ContainerWriterProjectionResponse,
): ContainerInfoPathEntry[] {
  return projection.path.map((bundle, index) => {
    const state = readContainerState(bundle);
    const kek = projection.containerKeks[index];
    if (!kek) {
      throw new Error("Container projection path and KEKs are inconsistent");
    }

    return {
      containerId: state.containerId,
      containerKeyEpoch: kek.containerKeyEpoch,
      containerKeyEpochId: kek.containerKeyEpochId,
      directGrantCount: state.directGrants.length,
      eventHash: state.eventHash,
      keyEpochHash: kek.keyEpochHash,
      keyTargetHash: kek.keyTargetHash,
      manifestHash: bundle.manifestHash,
      manifestHistoryCount: kek.containerManifestHistory.length,
      parentContainerId: state.parentContainerId,
      parentManifestHash: state.parentManifestHash,
      recipientTargetCount: kek.recipientTargets.length,
      referencedPrincipalCount: state.referencedPrincipalCount,
      wrapCount: kek.wraps.length,
    };
  });
}

function getContainerInfoSecurityDetails(
  projection: ContainerWriterProjectionResponse,
): ContainerInfoSecurityDetails {
  const path = getContainerInfoPathEntries(projection);
  const targetPathEntry = path.at(-1);
  const targetKek = projection.containerKeks.at(-1);
  if (!targetPathEntry || !targetKek) {
    throw new Error("Container projection is empty");
  }

  return {
    currentContainerKeyEpoch: targetPathEntry.containerKeyEpoch,
    currentContainerKeyEpochId: targetPathEntry.containerKeyEpochId,
    currentManifestHash: targetPathEntry.manifestHash,
    currentManifestHistoryCount: targetPathEntry.manifestHistoryCount,
    currentParentContainerKeyEpochId: targetKek.parentContainerKeyEpochId,
    currentReferencedPrincipalCount: targetPathEntry.referencedPrincipalCount,
    path,
    pathLength: path.length,
  };
}

function defaultContainerSyncCursors(input: {
  containerId: string;
  parentId: string | null;
}): ContainerInfoSyncCursor[] {
  return [
    {
      label: "Parent Listing",
      laneId: parentLaneId(input.parentId),
      laneKind: CONTAINER_PARENT_LANE,
      savedAt: null,
      watermarkId: null,
      watermarkUpdatedAt: null,
    },
    {
      label: "Child Containers",
      laneId: parentLaneId(input.containerId),
      laneKind: CONTAINER_PARENT_LANE,
      savedAt: null,
      watermarkId: null,
      watermarkUpdatedAt: null,
    },
    {
      label: "Documents",
      laneId: input.containerId,
      laneKind: CONTAINER_DOCUMENTS_LANE,
      savedAt: null,
      watermarkId: null,
      watermarkUpdatedAt: null,
    },
  ];
}

function shouldLoadRemoteContainerInfo(input: {
  localContainerInfo: LocalContainerInfoRecord;
  remoteInfoMode: ContainerInfoRemoteMode;
}): boolean {
  switch (input.remoteInfoMode) {
    case "always":
      return true;
    case "if-synced":
      return input.localContainerInfo.hasSyncedContainer;
    case "never":
      return false;
  }
}

export async function loadContainerInfo(input: {
  apiClient: ContainerInfoApi;
  containerId: string;
  containerProjection?: ContainerWriterProjectionResponse | null | undefined;
  execSql?: ExecSql | null;
  loadOrganizationGroups: () => Promise<
    ReadonlyArray<OrganizationGroupSummary>
  >;
  localContainerInfo?: LocalContainerInfoRecord | undefined;
  parentId?: string | null;
  remoteInfoMode?: ContainerInfoRemoteMode | undefined;
}): Promise<ContainerInfo> {
  const localContainerInfo: LocalContainerInfoRecord =
    input.localContainerInfo ?? {
      hasSyncedContainer: false,
      localCreatedAt: null,
      localUpdatedAt: null,
      organizationId: null,
      parentId: input.parentId ?? null,
    };
  const local = {
    createdAt: localContainerInfo.localCreatedAt,
    updatedAt: localContainerInfo.localUpdatedAt,
  };

  if (
    !shouldLoadRemoteContainerInfo({
      localContainerInfo,
      remoteInfoMode: input.remoteInfoMode ?? "always",
    })
  ) {
    return {
      local,
      remoteInfo: null,
    };
  }

  const [projection, groups] = await Promise.all([
    input.containerProjection
      ? Promise.resolve(input.containerProjection)
      : input.apiClient.getContainerWriterProjection(input.containerId),
    input.loadOrganizationGroups(),
  ]);

  if (!projection) {
    throw new Error("Container info could not be loaded.");
  }

  const target = getTargetContainerContext(projection);
  const state = readContainerState(target.manifest);

  return {
    local,
    remoteInfo: {
      grantRows: getContainerInfoGrantRows(projection),
      grants: sortContainerInfoGrants(
        state.directGrants.map(toContainerInfoGrant),
      ),
      groups: [...groups],
      security: getContainerInfoSecurityDetails(projection),
      syncCursors: defaultContainerSyncCursors({
        containerId: input.containerId,
        parentId: localContainerInfo.parentId,
      }),
    },
  };
}
