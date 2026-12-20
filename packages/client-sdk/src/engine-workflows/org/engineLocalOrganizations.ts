import type { EngineWasmContainerSummary } from "@tearleads/core/engine-wasm";
import {
  compareCanonicalStrings,
  deriveOrganizationMetadataContainerSystemSlot,
} from "@tearleads/crypto";
import type { LocalOrganizationSummary } from "../../client";
import { ORGANIZATION_PROFILE_DOCUMENT_KIND } from "../../data/documents/documentConstants";
import type { EngineClient } from "../../engine";
import {
  getOrganizationProfileDocumentLocalId,
  readOrganizationProfileName,
} from "../../workflows/organizations/profiles/organizationProfileMetadata";

interface LocalOrgContainerGroup {
  readonly containers: EngineWasmContainerSummary[];
  earliestLocalCreatedAt: string;
  root: { readonly id: string; readonly localCreatedAt: string } | null;
}

function indexContainersByOrganization(
  containers: ReadonlyArray<EngineWasmContainerSummary>,
): Map<string, LocalOrgContainerGroup> {
  const byOrg = new Map<string, LocalOrgContainerGroup>();
  for (const item of containers) {
    const createdAt = item.localCreatedAt ?? item.localUpdatedAt ?? "";
    const existing = byOrg.get(item.organizationId);
    const entry: LocalOrgContainerGroup = existing ?? {
      containers: [],
      earliestLocalCreatedAt: createdAt,
      root: null,
    };
    if (!existing) byOrg.set(item.organizationId, entry);
    entry.containers.push(item);
    if (createdAt < entry.earliestLocalCreatedAt) {
      entry.earliestLocalCreatedAt = createdAt;
    }
    const isRootContainer = item.parentId === null && !item.systemSlot;
    if (isRootContainer && entry.root === null) {
      entry.root = { id: item.id, localCreatedAt: createdAt };
    }
  }
  return byOrg;
}

function compareLocalOrgEntries(
  [leftId, left]: [string, LocalOrgContainerGroup],
  [rightId, right]: [string, LocalOrgContainerGroup],
): number {
  if (left.root && right.root) {
    return (
      compareCanonicalStrings(
        left.root.localCreatedAt,
        right.root.localCreatedAt,
      ) ||
      compareCanonicalStrings(leftId, rightId) ||
      compareCanonicalStrings(left.root.id, right.root.id)
    );
  }
  if (left.root || right.root) {
    return left.root ? -1 : 1;
  }
  return (
    compareCanonicalStrings(
      left.earliestLocalCreatedAt,
      right.earliestLocalCreatedAt,
    ) || compareCanonicalStrings(leftId, rightId)
  );
}

function toStringFields(
  fields: Readonly<Record<string, unknown>>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "string") {
      result[key] = value;
    }
  }
  return result;
}

async function readEngineOrganizationNameFromDocument(
  client: EngineClient,
  localId: string,
): Promise<string | null> {
  try {
    const response = await client.dispatch({ localId, method: "readDocument" });
    if (response.kind !== "documentRead") return null;
    return readOrganizationProfileName(
      toStringFields(response.document.fields),
    );
  } catch {
    return null;
  }
}

async function resolveNameByProfileDocumentId(
  client: EngineClient,
  organizationId: string,
  profileDocumentId: string,
): Promise<string | null> {
  const directName = await readEngineOrganizationNameFromDocument(
    client,
    profileDocumentId,
  );
  if (directName !== null) return directName;
  try {
    const listed = await client.dispatch({
      method: "listAllDocuments",
      options: {
        documentKind: ORGANIZATION_PROFILE_DOCUMENT_KIND,
        organizationId,
      },
    });
    if (listed.kind !== "allDocuments") return null;
    const match = listed.result.documents.find(
      (doc) => doc.documentId === profileDocumentId,
    );
    return match
      ? readEngineOrganizationNameFromDocument(client, match.localId)
      : null;
  } catch {
    return null;
  }
}

async function resolveNameFromMetadataContainer(
  client: EngineClient,
  containers: ReadonlyArray<EngineWasmContainerSummary>,
  organizationId: string,
): Promise<string | null> {
  try {
    const metadataSlot = await deriveOrganizationMetadataContainerSystemSlot({
      organizationId,
    });
    // Not one that only claims the role: its documents prove no name.
    const metadataContainer = containers.find(
      (container) =>
        container.systemSlot === metadataSlot &&
        container.claimedSystemSlot === undefined,
    );
    if (!metadataContainer) return null;
    const docs = await client.dispatch({
      containerId: metadataContainer.id,
      method: "listDocuments",
    });
    if (docs.kind !== "documents") return null;
    for (const doc of docs.documents) {
      const name = await readEngineOrganizationNameFromDocument(
        client,
        doc.localId,
      );
      if (name !== null) return name;
    }
  } catch {
    return null;
  }
  return null;
}

async function resolveEngineOrganizationName(input: {
  readonly client: EngineClient;
  readonly containers: ReadonlyArray<EngineWasmContainerSummary>;
  readonly organizationId: string;
  readonly profileDocumentId: string | null;
}): Promise<string | null> {
  const { client, containers, organizationId, profileDocumentId } = input;
  const aliasName = await readEngineOrganizationNameFromDocument(
    client,
    getOrganizationProfileDocumentLocalId({ organizationId }),
  );
  if (aliasName !== null) return aliasName;
  if (profileDocumentId) {
    const byId = await resolveNameByProfileDocumentId(
      client,
      organizationId,
      profileDocumentId,
    );
    if (byId !== null) return byId;
  }
  return resolveNameFromMetadataContainer(client, containers, organizationId);
}

function indexOrganizationProfileTitles(
  documents: ReadonlyArray<{
    readonly containerId?: string | null | undefined;
    readonly documentId: string | null;
    readonly localId: string;
    readonly title: string;
  }>,
): {
  readonly byDocumentId: ReadonlyMap<string, string>;
  readonly byLocalId: ReadonlyMap<string, string>;
} {
  const byDocumentId = new Map<string, string>();
  const byLocalId = new Map<string, string>();
  for (const doc of documents) {
    const trimmed = doc.title.trim();
    if (trimmed.length === 0) continue;
    byLocalId.set(doc.localId, trimmed);
    if (doc.documentId) {
      byDocumentId.set(doc.documentId, trimmed);
    }
  }
  return { byDocumentId, byLocalId };
}

export async function listEngineLocalOrganizations(
  client: EngineClient,
  requesterUserId?: string,
): Promise<LocalOrganizationSummary[]> {
  const [localOrgsRes, containersRes, profilesRes] = await Promise.all([
    client.dispatch({
      method: "listLocalOrganizations",
      ...(requesterUserId ? { requesterUserId } : {}),
    }),
    client.dispatch({ method: "listContainers" }),
    client.dispatch({
      method: "listAllDocuments",
      options: { documentKind: ORGANIZATION_PROFILE_DOCUMENT_KIND },
    }),
  ]);
  const containers =
    containersRes.kind === "containers" ? containersRes.containers : [];
  const indexedProfiles = indexOrganizationProfileTitles(
    profilesRes.kind === "allDocuments" ? profilesRes.result.documents : [],
  );
  const profileIds = new Map<string, string | null>();
  if (localOrgsRes.kind === "localOrganizations") {
    for (const org of localOrgsRes.organizations) {
      profileIds.set(org.organizationId, org.profileDocumentId);
    }
  }
  const indexed = indexContainersByOrganization(containers);
  if (localOrgsRes.kind === "localOrganizations") {
    for (const org of localOrgsRes.organizations) {
      if (!indexed.has(org.organizationId)) {
        indexed.set(org.organizationId, {
          containers: [],
          earliestLocalCreatedAt: org.updatedAt ?? "",
          root: null,
        });
      }
    }
  }
  const sorted = [...indexed.entries()].sort(compareLocalOrgEntries);
  return Promise.all(
    sorted.map(async ([organizationId, group]) => {
      const profileDocumentId = profileIds.get(organizationId) ?? null;
      const aliasLocalId = getOrganizationProfileDocumentLocalId({
        organizationId,
      });
      const fastName =
        indexedProfiles.byLocalId.get(aliasLocalId) ??
        (profileDocumentId
          ? (indexedProfiles.byDocumentId.get(profileDocumentId) ?? null)
          : null);
      return {
        name:
          fastName ??
          (await resolveEngineOrganizationName({
            client,
            containers: group.containers,
            organizationId,
            profileDocumentId,
          })),
        organizationId,
        rootContainerId: group.root?.id ?? null,
      };
    }),
  );
}
