import type { ServedAccessManifestBundleWireResponse } from "../util";
import type {
  ContainerKekWireLevel,
  ContainerKeyingPathResponse,
  ContainerWriterProjectionResponse,
} from "./container";
import {
  type ContainerDeletionProof,
  type DecodedContainerDeletionProof,
  decodeFailedContainerItem,
  encodeFailedContainerItem,
  type FailedContainerBatchItem,
} from "./containerDeletionProofWire";
import type { DocumentWriterProjectionResponse } from "./documentMutation";
import { containerKeyingPathReferences } from "./manifestBundleReferences";
import {
  decodeProjectionPolicyEvidence,
  encodeProjectionPolicyEvidence,
  type HeldDirectoryPayloads,
} from "./policyEvidenceWire";
import type {
  ProjectionPolicyEvidenceResponse,
  ProjectionPolicyEvidenceWireResponse,
} from "./projectionPolicyEvidence";
import {
  collectUsedDirectories,
  type HeldDirectoryUsed,
  withHeldCitations,
} from "./writerProjectionHeldCitations";
import {
  type ContainerMetadataDocumentProjectionWire,
  type ContainerWriterProjectionBatchResultWire,
  type DocumentWriterProjectionBatchFailure,
  type DocumentWriterProjectionBatchResultWire,
  type QueryContainerWriterProjectionsWireResponse,
  QueryContainerWriterProjectionsWireResponseSchema,
  type QueryDocumentWriterProjectionsWireResponse,
  QueryDocumentWriterProjectionsWireResponseSchema,
} from "./writerProjectionQuery";
import {
  bundleCitations,
  bundleResolver,
  decodeKeyingPath,
  encodeKeyingPath,
  type HeldKekLevelDigest,
  noHeldLevels,
} from "./writerProjectionWire";

type ServedBundle = ServedAccessManifestBundleWireResponse;
type HeldLevels = ReadonlyMap<string, ContainerKekWireLevel>;

export type ContainerWriterProjectionBatchItemInput =
  | {
      readonly containerId: string;
      readonly metadataDocument?:
        | Omit<
            DocumentWriterProjectionResponse,
            "authorizingContainerPaths" | "policyEvidence"
          >
        | undefined;
      readonly metadataDocumentFailure?:
        | DocumentWriterProjectionBatchFailure
        | undefined;
      readonly projection: ContainerKeyingPathResponse;
    }
  | FailedContainerBatchItem<ContainerDeletionProof>;

export type DecodedContainerWriterProjectionBatchItem =
  | {
      readonly containerId: string;
      readonly metadataDocument?: DocumentWriterProjectionResponse | undefined;
      readonly metadataDocumentFailure?:
        | DocumentWriterProjectionBatchFailure
        | undefined;
      readonly projection: ContainerWriterProjectionResponse;
    }
  | FailedContainerBatchItem<DecodedContainerDeletionProof>;

export type DocumentWriterProjectionBatchItemInput =
  | {
      readonly documentId: string;
      readonly organizationId: string;
      readonly projection: Omit<
        DocumentWriterProjectionResponse,
        "policyEvidence"
      >;
    }
  | {
      readonly documentId: string;
      readonly failure: DocumentWriterProjectionBatchFailure;
    };

export type DecodedDocumentWriterProjectionBatchItem =
  | {
      readonly documentId: string;
      readonly projection: DocumentWriterProjectionResponse;
    }
  | {
      readonly documentId: string;
      readonly failure: DocumentWriterProjectionBatchFailure;
    };

function encodePolicyEvidenceMap(
  byOrg: Readonly<Record<string, ProjectionPolicyEvidenceResponse>>,
  heldDirectories: ReadonlySet<string>,
): Record<string, ProjectionPolicyEvidenceWireResponse> {
  return Object.fromEntries(
    Object.entries(byOrg).map(([orgId, evidence]) => [
      orgId,
      encodeProjectionPolicyEvidence(evidence, heldDirectories),
    ]),
  );
}

function decodePolicyEvidenceMap(
  byOrg: Readonly<Record<string, ProjectionPolicyEvidenceWireResponse>>,
  heldDirectories: HeldDirectoryPayloads,
): Map<
  string,
  {
    readonly decoded: ProjectionPolicyEvidenceResponse;
    readonly usedDirectories: readonly HeldDirectoryUsed[];
  }
> | null {
  const map = new Map<
    string,
    {
      readonly decoded: ProjectionPolicyEvidenceResponse;
      readonly usedDirectories: readonly HeldDirectoryUsed[];
    }
  >();
  for (const [orgId, wire] of Object.entries(byOrg)) {
    const usedDirectories = collectUsedDirectories(wire, heldDirectories);
    const decoded = decodeProjectionPolicyEvidence(wire, heldDirectories);
    if (!decoded) return null;
    map.set(orgId, { decoded, usedDirectories });
  }
  return map;
}

export function encodeContainerWriterProjectionBatch(input: {
  readonly heldDirectories?: ReadonlySet<string>;
  readonly heldLevel?: HeldKekLevelDigest;
  readonly known?: ReadonlySet<string>;
  readonly policyEvidenceByOrganization: Readonly<
    Record<string, ProjectionPolicyEvidenceResponse>
  >;
  readonly results: readonly ContainerWriterProjectionBatchItemInput[];
}): QueryContainerWriterProjectionsWireResponse {
  const { cite, bundles, omitted } = bundleCitations(input.known ?? new Set());
  const heldLevel = input.heldLevel ?? noHeldLevels;
  const results: ContainerWriterProjectionBatchResultWire[] = input.results.map(
    (item) => {
      if ("failure" in item) return encodeFailedContainerItem(item, cite);
      const projection = encodeKeyingPath(item.projection, cite, heldLevel);
      const meta = item.metadataDocument;
      const metadataDocument:
        | ContainerMetadataDocumentProjectionWire
        | undefined = meta
        ? {
            contentKeyBundle: meta.contentKeyBundle,
            ...(meta.contentKeyBundleStale
              ? { contentKeyBundleStale: true }
              : {}),
            documentContainerManifestHistory:
              meta.documentContainerManifestHistory.map(cite),
            documentId: meta.documentId,
            documentKekTargets: meta.documentKekTargets,
            documentManifest: cite(meta.documentManifest),
            documentManifestContainerPaths:
              meta.documentManifestContainerPaths.map((p) => p.map(cite)),
            documentManifestHistory: meta.documentManifestHistory.map(cite),
          }
        : undefined;
      return {
        containerId: item.containerId,
        projection,
        ...(metadataDocument === undefined ? {} : { metadataDocument }),
        ...(item.metadataDocumentFailure === undefined
          ? {}
          : { metadataDocumentFailure: item.metadataDocumentFailure }),
      };
    },
  );
  return {
    bundles: bundles(),
    omittedBundles: omitted(),
    policyEvidenceByOrganization: encodePolicyEvidenceMap(
      input.policyEvidenceByOrganization,
      input.heldDirectories ?? new Set(),
    ),
    results,
  };
}

function omittedIntersection(
  omittedSet: ReadonlySet<string>,
  cited: readonly unknown[],
): string[] {
  const matched = new Set<string>();
  for (const hash of cited) {
    if (typeof hash === "string" && omittedSet.has(hash)) matched.add(hash);
  }
  return [...matched];
}

function decodeMetadataDoc(input: {
  readonly containerPath: ContainerKeyingPathResponse;
  readonly containerRefs: readonly unknown[];
  readonly held: ReadonlyMap<string, ServedBundle>;
  readonly meta: ContainerMetadataDocumentProjectionWire;
  readonly omittedSet: ReadonlySet<string>;
  readonly policyEvidence: ProjectionPolicyEvidenceResponse;
  readonly resolve: (
    hash: string,
  ) => ReturnType<NonNullable<ReturnType<typeof bundleResolver>>>;
  readonly usedDirectories: readonly HeldDirectoryUsed[];
  readonly usedLevels: ReadonlyMap<string, ContainerKekWireLevel>;
}): DocumentWriterProjectionResponse {
  const { meta, resolve } = input;
  const cited = [
    ...input.containerRefs,
    meta.documentManifest,
    ...meta.documentManifestHistory,
    ...meta.documentContainerManifestHistory,
    ...meta.documentManifestContainerPaths.flat(),
  ];
  return withHeldCitations(
    {
      authorizingContainerPaths: [structuredClone(input.containerPath)],
      contentKeyBundle: structuredClone(meta.contentKeyBundle),
      ...(meta.contentKeyBundleStale ? { contentKeyBundleStale: true } : {}),
      documentContainerManifestHistory:
        meta.documentContainerManifestHistory.map(resolve),
      documentId: meta.documentId,
      documentKekTargets: structuredClone(meta.documentKekTargets),
      documentManifest: resolve(meta.documentManifest),
      documentManifestContainerPaths: meta.documentManifestContainerPaths.map(
        (path) => path.map(resolve),
      ),
      documentManifestHistory: meta.documentManifestHistory.map(resolve),
      policyEvidence: structuredClone(input.policyEvidence),
    },
    omittedIntersection(input.omittedSet, cited),
    input.held,
    input.usedLevels,
    input.usedDirectories,
  );
}

function decodeContainerBatchItem(input: {
  readonly evidenceMap: NonNullable<ReturnType<typeof decodePolicyEvidenceMap>>;
  readonly held: ReadonlyMap<string, ServedBundle>;
  readonly heldLevels: HeldLevels;
  readonly item: ContainerWriterProjectionBatchResultWire;
  readonly omittedSet: ReadonlySet<string>;
  readonly resolve: NonNullable<ReturnType<typeof bundleResolver>>;
}): DecodedContainerWriterProjectionBatchItem | null {
  const { item } = input;
  if ("failure" in item) {
    return decodeFailedContainerItem(
      item,
      input.resolve,
      (organizationId) => input.evidenceMap.get(organizationId)?.decoded,
    );
  }
  const evidence = input.evidenceMap.get(item.projection.organizationId);
  if (!evidence) return null;
  const usedLevels = new Map<string, ContainerKekWireLevel>();
  const path = decodeKeyingPath(
    item.projection,
    input.resolve,
    input.heldLevels,
    usedLevels,
  );
  if (!path) return null;
  const containerRefs = containerKeyingPathReferences(item.projection);
  const projection = withHeldCitations(
    { ...path, policyEvidence: structuredClone(evidence.decoded) },
    omittedIntersection(input.omittedSet, containerRefs),
    input.held,
    usedLevels,
    evidence.usedDirectories,
  );
  const metadataDocument = item.metadataDocument
    ? decodeMetadataDoc({
        containerPath: path,
        containerRefs,
        held: input.held,
        meta: item.metadataDocument,
        omittedSet: input.omittedSet,
        policyEvidence: evidence.decoded,
        resolve: input.resolve,
        usedDirectories: evidence.usedDirectories,
        usedLevels,
      })
    : undefined;
  return {
    containerId: item.containerId,
    projection,
    ...(metadataDocument === undefined ? {} : { metadataDocument }),
    ...(item.metadataDocumentFailure === undefined
      ? {}
      : { metadataDocumentFailure: item.metadataDocumentFailure }),
  };
}

export function decodeContainerWriterProjectionBatch(
  value: unknown,
  held: ReadonlyMap<string, ServedBundle> = new Map(),
  heldLevels: HeldLevels = new Map(),
  heldDirectories: HeldDirectoryPayloads = new Map(),
): readonly DecodedContainerWriterProjectionBatchItem[] | null {
  const parsed =
    QueryContainerWriterProjectionsWireResponseSchema.safeParse(value);
  if (!parsed.success) return null;
  const { bundles, omittedBundles, policyEvidenceByOrganization, results } =
    parsed.data;
  const resolve = bundleResolver(bundles, omittedBundles, held);
  const evidenceMap = decodePolicyEvidenceMap(
    policyEvidenceByOrganization,
    heldDirectories,
  );
  if (!resolve || !evidenceMap) return null;
  const omittedSet = new Set(omittedBundles);
  const decoded: DecodedContainerWriterProjectionBatchItem[] = [];
  for (const item of results) {
    const resolved = decodeContainerBatchItem({
      evidenceMap,
      held,
      heldLevels,
      item,
      omittedSet,
      resolve,
    });
    if (!resolved) return null;
    decoded.push(resolved);
  }
  return decoded;
}

export function encodeDocumentWriterProjectionBatch(input: {
  readonly heldDirectories?: ReadonlySet<string>;
  readonly heldLevel?: HeldKekLevelDigest;
  readonly known?: ReadonlySet<string>;
  readonly policyEvidenceByOrganization: Readonly<
    Record<string, ProjectionPolicyEvidenceResponse>
  >;
  readonly results: readonly DocumentWriterProjectionBatchItemInput[];
}): QueryDocumentWriterProjectionsWireResponse {
  const { cite, bundles, omitted } = bundleCitations(input.known ?? new Set());
  const heldLevel = input.heldLevel ?? noHeldLevels;
  const results: DocumentWriterProjectionBatchResultWire[] = input.results.map(
    (item) => {
      if ("failure" in item) return item;
      const doc = item.projection;
      const [firstPath, ...otherPaths] = doc.authorizingContainerPaths.map(
        (p) => encodeKeyingPath(p, cite, heldLevel),
      );
      if (!firstPath) {
        throw new Error("Document projection requires an authorizing path");
      }
      return {
        documentId: item.documentId,
        projection: {
          authorizingContainerPaths: [firstPath, ...otherPaths],
          contentKeyBundle: doc.contentKeyBundle,
          ...(doc.contentKeyBundleStale ? { contentKeyBundleStale: true } : {}),
          documentContainerManifestHistory:
            doc.documentContainerManifestHistory.map(cite),
          documentId: doc.documentId,
          documentKekTargets: doc.documentKekTargets,
          documentManifest: cite(doc.documentManifest),
          documentManifestContainerPaths:
            doc.documentManifestContainerPaths.map((p) => p.map(cite)),
          documentManifestHistory: doc.documentManifestHistory.map(cite),
          ...(doc.linkedContainerPublicPaths?.length
            ? {
                linkedContainerPublicPaths: doc.linkedContainerPublicPaths.map(
                  (e) => ({ ...e, path: e.path.map(cite) }),
                ),
              }
            : {}),
          organizationId: item.organizationId,
        },
      };
    },
  );
  return {
    bundles: bundles(),
    omittedBundles: omitted(),
    policyEvidenceByOrganization: encodePolicyEvidenceMap(
      input.policyEvidenceByOrganization,
      input.heldDirectories ?? new Set(),
    ),
    results,
  };
}

function decodeDocumentBatchItem(input: {
  readonly evidenceMap: NonNullable<ReturnType<typeof decodePolicyEvidenceMap>>;
  readonly held: ReadonlyMap<string, ServedBundle>;
  readonly heldLevels: HeldLevels;
  readonly item: DocumentWriterProjectionBatchResultWire;
  readonly omittedSet: ReadonlySet<string>;
  readonly resolve: NonNullable<ReturnType<typeof bundleResolver>>;
}): DecodedDocumentWriterProjectionBatchItem | null {
  const { item, resolve } = input;
  if ("failure" in item) return item;
  const doc = item.projection;
  const evidence = input.evidenceMap.get(doc.organizationId);
  if (!evidence) return null;
  const usedLevels = new Map<string, ContainerKekWireLevel>();
  const paths: ContainerKeyingPathResponse[] = [];
  for (const p of doc.authorizingContainerPaths) {
    const decodedPath = decodeKeyingPath(
      p,
      resolve,
      input.heldLevels,
      usedLevels,
    );
    if (!decodedPath) return null;
    paths.push(decodedPath);
  }
  const [firstPath, ...otherPaths] = paths;
  if (!firstPath) return null;
  const cited = [
    doc.documentManifest,
    ...doc.documentManifestHistory,
    ...doc.documentContainerManifestHistory,
    ...doc.documentManifestContainerPaths.flat(),
    ...doc.authorizingContainerPaths.flatMap(containerKeyingPathReferences),
    ...(doc.linkedContainerPublicPaths?.flatMap((entry) => entry.path) ?? []),
  ];
  return {
    documentId: item.documentId,
    projection: withHeldCitations(
      {
        authorizingContainerPaths: [firstPath, ...otherPaths],
        contentKeyBundle: doc.contentKeyBundle,
        ...(doc.contentKeyBundleStale ? { contentKeyBundleStale: true } : {}),
        documentContainerManifestHistory:
          doc.documentContainerManifestHistory.map(resolve),
        documentId: doc.documentId,
        documentKekTargets: doc.documentKekTargets,
        documentManifest: resolve(doc.documentManifest),
        documentManifestContainerPaths: doc.documentManifestContainerPaths.map(
          (p) => p.map(resolve),
        ),
        documentManifestHistory: doc.documentManifestHistory.map(resolve),
        ...(doc.linkedContainerPublicPaths?.length
          ? {
              linkedContainerPublicPaths: doc.linkedContainerPublicPaths.map(
                (e) => ({ ...e, path: e.path.map(resolve) }),
              ),
            }
          : {}),
        policyEvidence: structuredClone(evidence.decoded),
      },
      omittedIntersection(input.omittedSet, cited),
      input.held,
      usedLevels,
      evidence.usedDirectories,
    ),
  };
}

export function decodeDocumentWriterProjectionBatch(
  value: unknown,
  held: ReadonlyMap<string, ServedBundle> = new Map(),
  heldLevels: HeldLevels = new Map(),
  heldDirectories: HeldDirectoryPayloads = new Map(),
): readonly DecodedDocumentWriterProjectionBatchItem[] | null {
  const parsed =
    QueryDocumentWriterProjectionsWireResponseSchema.safeParse(value);
  if (!parsed.success) return null;
  const { bundles, omittedBundles, policyEvidenceByOrganization, results } =
    parsed.data;
  const resolve = bundleResolver(bundles, omittedBundles, held);
  const evidenceMap = decodePolicyEvidenceMap(
    policyEvidenceByOrganization,
    heldDirectories,
  );
  if (!resolve || !evidenceMap) return null;
  const omittedSet = new Set(omittedBundles);
  const decoded: DecodedDocumentWriterProjectionBatchItem[] = [];
  for (const item of results) {
    const resolved = decodeDocumentBatchItem({
      evidenceMap,
      held,
      heldLevels,
      item,
      omittedSet,
      resolve,
    });
    if (!resolved) return null;
    decoded.push(resolved);
  }
  return decoded;
}
