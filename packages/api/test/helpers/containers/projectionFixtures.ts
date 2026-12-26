import { expect } from "bun:test";
import type { TestUser } from "@tearleads/test-utils";
import type {
  QueryContainerWriterProjectionsRequest,
  QueryDocumentWriterProjectionsRequest,
} from "@tearleads/validators/request";
import {
  decodeContainerWriterProjectionBatch,
  decodeDocumentWriterProjectionBatch,
  isQueryContainerWriterProjectionsWireResponse,
  isQueryDocumentWriterProjectionsWireResponse,
} from "@tearleads/validators/response";
import { postJson } from "../containerMutationRoutes";
import {
  accessManifestFromContainerResponse,
  createDocument,
  kekStateFromContainerResponse,
  type StoredRootFixture,
} from "../keyingWriterProjectionKit";

async function queryProjectionBatch<TWire, TDecoded>(input: {
  readonly decode: (wire: TWire) => TDecoded | null;
  readonly guard: (value: unknown) => value is TWire;
  readonly label: string;
  readonly path: string;
  readonly request: unknown;
  readonly token: string;
}): Promise<{ readonly decoded: TDecoded; readonly wire: TWire }> {
  const response = await postJson({
    path: input.path,
    request: input.request,
    token: input.token,
  });
  expect(response.status).toBe(200);
  const wire: unknown = await response.json();
  expect(input.guard(wire)).toBe(true);
  if (!input.guard(wire)) {
    throw new Error(`Expected valid batch ${input.label} projection response`);
  }
  const decoded = input.decode(wire);
  if (!decoded) {
    throw new Error(`Expected batch ${input.label} projection to decode`);
  }
  return { decoded, wire };
}

export function queryContainerProjectionBatch(
  token: string,
  request: QueryContainerWriterProjectionsRequest,
  held?: {
    readonly bundles?: Parameters<
      typeof decodeContainerWriterProjectionBatch
    >[1];
    readonly directories?: Parameters<
      typeof decodeContainerWriterProjectionBatch
    >[3];
    readonly levels?: Parameters<
      typeof decodeContainerWriterProjectionBatch
    >[2];
  },
) {
  return queryProjectionBatch({
    decode: (wire) =>
      decodeContainerWriterProjectionBatch(
        wire,
        held?.bundles,
        held?.levels,
        held?.directories,
      ),
    guard: isQueryContainerWriterProjectionsWireResponse,
    label: "container",
    path: "/containers/writer-projections/query",
    request,
    token,
  });
}

export function queryDocumentProjectionBatch(
  token: string,
  request: QueryDocumentWriterProjectionsRequest,
) {
  return queryProjectionBatch({
    decode: decodeDocumentWriterProjectionBatch,
    guard: isQueryDocumentWriterProjectionsWireResponse,
    label: "document",
    path: "/documents/writer-projections/query",
    request,
    token,
  });
}

/** Creates a signed document inside a committed direct child of `root`. */
export async function createDocumentInChildContainer(input: {
  readonly child: Parameters<typeof kekStateFromContainerResponse>[0];
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
}) {
  const childBundle = await accessManifestFromContainerResponse(input.child);
  const childKek = await kekStateFromContainerResponse(input.child);
  return createDocument({
    containerPath: [input.root.bundle, childBundle],
    owner: input.owner,
    root: {
      bundle: childBundle,
      kekState: childKek,
      principalPolicies: input.root.principalPolicies,
    },
  });
}
