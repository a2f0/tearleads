import type { ServedAccessManifestBundleWireResponse } from "../util";
import type {
  ContainerKekWireLevel,
  ContainerKeyingPathResponse,
  ContainerWriterProjectionResponse,
} from "./containers/container";
import {
  type ContainerDeletionProof,
  type DecodedContainerDeletionProof,
  decodeFailedContainerItem,
  encodeFailedContainerItem,
  type FailedContainerBatchItem,
} from "./containers/containerDeletionProofWire";
import type { DocumentWriterProjectionResponse } from "./documents/documentMutation";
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
  omittedIntersection,
  withHeldCitations,
} from "./writerProjectionHeldCitations";
import {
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

interface DecodedEvidence {
  readonly decoded: ProjectionPolicyEvidenceResponse;
  readonly usedDirectories: readonly HeldDirectoryUsed[];
}

function decodePolicyEvidenceMap(
  byOrg: Readonly<Record<string, ProjectionPolicyEvidenceWireResponse>>,
  heldDirectories: HeldDirectoryPayloads,
): Map<string, DecodedEvidence> | null {
  const map = new Map<string, DecodedEvidence>();
  for (const [orgId, wire] of Object.entries(byOrg)) {
    const usedDirectories = collectUsedDirectories(wire, heldDirectories);
    const decoded = decodeProjectionPolicyEvidence(wire, heldDirectories);
    if (!decoded) return null;
    map.set(orgId, { decoded, usedDirectories });
  }
  return map;
}

/** The document fields both batches carry, around manifests in either form. */
type DocumentBody<Manifest> = Pick<
  DocumentWriterProjectionResponse,
  | "contentKeyBundle"
  | "contentKeyBundleStale"
  | "documentId"
  | "documentKekTargets"
> & {
  readonly documentContainerManifestHistory: readonly Manifest[];
  readonly documentManifest: Manifest;
  readonly documentManifestContainerPaths: readonly (readonly Manifest[])[];
  readonly documentManifestHistory: readonly Manifest[];
};

/**
 * A document's fields with every manifest replaced: by its hash to send it,
 * by its bundle to read it.
 */
function mapDocumentBody<From, To>(
  doc: DocumentBody<From>,
  replace: (manifest: From) => To,
) {
  return {
    contentKeyBundle: doc.contentKeyBundle,
    ...(doc.contentKeyBundleStale
      ? { contentKeyBundleStale: true as const }
      : {}),
    documentContainerManifestHistory:
      doc.documentContainerManifestHistory.map(replace),
    documentId: doc.documentId,
    documentKekTargets: doc.documentKekTargets,
    documentManifest: replace(doc.documentManifest),
    documentManifestContainerPaths: doc.documentManifestContainerPaths.map(
      (path) => path.map(replace),
    ),
    documentManifestHistory: doc.documentManifestHistory.map(replace),
  };
}

/** The public container paths a document links, when it links any. */
function mapPublicPaths<From, To, Entry extends { readonly path: From[] }>(
  entries: readonly Entry[] | undefined,
  replace: (manifest: From) => To,
) {
  return entries?.length
    ? {
        linkedContainerPublicPaths: entries.map((entry) => ({
          ...entry,
          path: entry.path.map(replace),
        })),
      }
    : {};
}

/** Every manifest hash a document's own fields cite. */
function documentCitations(doc: DocumentBody<string>): string[] {
  return [
    doc.documentManifest,
    ...doc.documentManifestHistory,
    ...doc.documentContainerManifestHistory,
    ...doc.documentManifestContainerPaths.flat(),
  ];
}

/** What a container's result says of its metadata document, if anything. */
function metadataFields<Metadata>(
  metadataDocument: Metadata | undefined,
  failure: DocumentWriterProjectionBatchFailure | undefined,
) {
  return {
    ...(metadataDocument === undefined ? {} : { metadataDocument }),
    ...(failure === undefined ? {} : { metadataDocumentFailure: failure }),
  };
}

type CiteBundle = ReturnType<typeof bundleCitations>["cite"];

interface BatchToEncode<Item> {
  readonly heldDirectories?: ReadonlySet<string>;
  readonly heldLevel?: HeldKekLevelDigest;
  readonly known?: ReadonlySet<string>;
  readonly policyEvidenceByOrganization: Readonly<
    Record<string, ProjectionPolicyEvidenceResponse>
  >;
  readonly results: readonly Item[];
}

/** Encodes each result, then serves every manifest they cite once. */
function encodeBatch<Item, Result>(
  input: BatchToEncode<Item>,
  encodeItem: (
    item: Item,
    cite: CiteBundle,
    heldLevel: HeldKekLevelDigest,
  ) => Result,
) {
  const { cite, bundles, omitted } = bundleCitations(input.known ?? new Set());
  const heldLevel = input.heldLevel ?? noHeldLevels;
  const results = input.results.map((item) =>
    encodeItem(item, cite, heldLevel),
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

function encodeContainerBatchItem(
  item: ContainerWriterProjectionBatchItemInput,
  cite: CiteBundle,
  heldLevel: HeldKekLevelDigest,
): ContainerWriterProjectionBatchResultWire {
  if ("failure" in item) return encodeFailedContainerItem(item, cite);
  const projection = encodeKeyingPath(item.projection, cite, heldLevel);
  const metadataDocument =
    item.metadataDocument && mapDocumentBody(item.metadataDocument, cite);
  return {
    containerId: item.containerId,
    projection,
    ...metadataFields(metadataDocument, item.metadataDocumentFailure),
  };
}

export function encodeContainerWriterProjectionBatch(
  input: BatchToEncode<ContainerWriterProjectionBatchItemInput>,
): QueryContainerWriterProjectionsWireResponse {
  return encodeBatch(input, encodeContainerBatchItem);
}

/** One result of a batch, with what the whole batch shares. */
interface BatchItemToDecode<Item> {
  readonly evidenceMap: ReadonlyMap<string, DecodedEvidence>;
  readonly held: ReadonlyMap<string, ServedBundle>;
  readonly heldLevels: HeldLevels;
  readonly item: Item;
  readonly omittedSet: ReadonlySet<string>;
  readonly resolve: NonNullable<ReturnType<typeof bundleResolver>>;
}

/**
 * Decodes a parsed batch against what the caller holds. One result that can't
 * be rebuilt makes the whole batch unusable.
 */
function decodeBatch<Item, Decoded>(
  batch: {
    readonly bundles: Record<string, ServedBundle>;
    readonly omittedBundles: readonly string[];
    readonly policyEvidenceByOrganization: Readonly<
      Record<string, ProjectionPolicyEvidenceWireResponse>
    >;
    readonly results: readonly Item[];
  },
  held: ReadonlyMap<string, ServedBundle>,
  heldLevels: HeldLevels,
  heldDirectories: HeldDirectoryPayloads,
  decodeItem: (input: BatchItemToDecode<Item>) => Decoded | null,
): readonly Decoded[] | null {
  const resolve = bundleResolver(batch.bundles, batch.omittedBundles, held);
  const evidenceMap = decodePolicyEvidenceMap(
    batch.policyEvidenceByOrganization,
    heldDirectories,
  );
  if (!resolve || !evidenceMap) return null;
  const shared = {
    evidenceMap,
    held,
    heldLevels,
    omittedSet: new Set(batch.omittedBundles),
    resolve,
  };
  const decoded: Decoded[] = [];
  for (const item of batch.results) {
    const resolved = decodeItem({ ...shared, item });
    if (!resolved) return null;
    decoded.push(resolved);
  }
  return decoded;
}

function decodeContainerBatchItem(
  input: BatchItemToDecode<ContainerWriterProjectionBatchResultWire>,
): DecodedContainerWriterProjectionBatchItem | null {
  const { item, resolve } = input;
  if ("failure" in item) {
    return decodeFailedContainerItem(item, input);
  }
  const evidence = input.evidenceMap.get(item.projection.organizationId);
  if (!evidence) return null;
  const usedLevels = new Map<string, ContainerKekWireLevel>();
  const path = decodeKeyingPath(
    item.projection,
    resolve,
    input.heldLevels,
    usedLevels,
  );
  if (!path) return null;
  const containerRefs = containerKeyingPathReferences(item.projection);
  // Names the held citations a projection used that the response left out.
  const withHeld = <T extends object>(projection: T, cited: unknown[]): T =>
    withHeldCitations(
      projection,
      omittedIntersection(input.omittedSet, cited),
      input.held,
      usedLevels,
      evidence.usedDirectories,
    );
  const projection = withHeld(
    { ...path, policyEvidence: structuredClone(evidence.decoded) },
    containerRefs,
  );
  const meta = item.metadataDocument;
  // It shares the container's path and evidence, so it gets its own copies.
  const metadataDocument: DocumentWriterProjectionResponse | undefined =
    meta &&
    withHeld(
      {
        authorizingContainerPaths: [structuredClone(path)],
        ...mapDocumentBody(structuredClone(meta), resolve),
        policyEvidence: structuredClone(evidence.decoded),
      },
      [...containerRefs, ...documentCitations(meta)],
    );
  return {
    containerId: item.containerId,
    projection,
    ...metadataFields(metadataDocument, item.metadataDocumentFailure),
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
  return parsed.success
    ? decodeBatch(
        parsed.data,
        held,
        heldLevels,
        heldDirectories,
        decodeContainerBatchItem,
      )
    : null;
}

function encodeDocumentBatchItem(
  item: DocumentWriterProjectionBatchItemInput,
  cite: CiteBundle,
  heldLevel: HeldKekLevelDigest,
): DocumentWriterProjectionBatchResultWire {
  if ("failure" in item) return item;
  const doc = item.projection;
  const [firstPath, ...otherPaths] = doc.authorizingContainerPaths.map((path) =>
    encodeKeyingPath(path, cite, heldLevel),
  );
  if (!firstPath) {
    throw new Error("Document projection requires an authorizing path");
  }
  return {
    documentId: item.documentId,
    projection: {
      authorizingContainerPaths: [firstPath, ...otherPaths],
      ...mapDocumentBody(doc, cite),
      ...mapPublicPaths(doc.linkedContainerPublicPaths, cite),
      organizationId: item.organizationId,
    },
  };
}

export function encodeDocumentWriterProjectionBatch(
  input: BatchToEncode<DocumentWriterProjectionBatchItemInput>,
): QueryDocumentWriterProjectionsWireResponse {
  return encodeBatch(input, encodeDocumentBatchItem);
}

function decodeDocumentBatchItem(
  input: BatchItemToDecode<DocumentWriterProjectionBatchResultWire>,
): DecodedDocumentWriterProjectionBatchItem | null {
  const { item, resolve } = input;
  if ("failure" in item) return item;
  const doc = item.projection;
  const evidence = input.evidenceMap.get(doc.organizationId);
  if (!evidence) return null;
  const usedLevels = new Map<string, ContainerKekWireLevel>();
  const paths: ContainerKeyingPathResponse[] = [];
  for (const path of doc.authorizingContainerPaths) {
    const decodedPath = decodeKeyingPath(
      path,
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
    ...documentCitations(doc),
    ...doc.authorizingContainerPaths.flatMap(containerKeyingPathReferences),
    ...(doc.linkedContainerPublicPaths?.flatMap((entry) => entry.path) ?? []),
  ];
  return {
    documentId: item.documentId,
    projection: withHeldCitations(
      {
        authorizingContainerPaths: [firstPath, ...otherPaths],
        ...mapDocumentBody(doc, resolve),
        ...mapPublicPaths(doc.linkedContainerPublicPaths, resolve),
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
  return parsed.success
    ? decodeBatch(
        parsed.data,
        held,
        heldLevels,
        heldDirectories,
        decodeDocumentBatchItem,
      )
    : null;
}
