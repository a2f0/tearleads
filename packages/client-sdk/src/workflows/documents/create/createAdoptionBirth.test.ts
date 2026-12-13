import { expect, test } from "bun:test";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import {
  linkedWriterProjection,
  linkLegFixture,
  movedWriterProjection,
} from "../../../../test/helpers/workflows/linkSetLegFixture";
import { KeyingCheckpointRepository } from "../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import { adoptExistingRemoteDocument } from "./createAdoption";

type Leg = Awaited<ReturnType<typeof linkLegFixture>>;

/**
 * A device retrying a lost create of `leg`'s document, which it targeted at
 * `expectedContainerId`, against a server that serves `served` for its id.
 */
async function adopt(input: {
  readonly expectedContainerId: string;
  readonly leg: Leg;
  readonly name: string;
  readonly served: DocumentWriterProjectionResponse;
}) {
  const { leg, served } = input;
  const { close, execSql } = await createTestExecSql(input.name);
  const primed: DocumentWriterProjectionResponse[] = [];
  const outcome = await adoptExistingRemoteDocument({
    apiClient: createMockApiClient({
      getDocumentWriterProjection: async () => served,
      primeDocumentWriterProjection: (_id, projection) => {
        primed.push(projection);
      },
    }),
    documentId: served.documentId,
    execSql,
    expectedContainerId: input.expectedContainerId,
    expectedOrganizationId: leg.projection.organizationId,
    expectedSignerUserId: leg.author.signerUserId,
    resolveProjectionUserKey: leg.resolveProjectionUserKey,
    targetSecretKey: leg.keyPair.secretKey,
  }).then(
    (adopted) => ({ adopted, error: null }),
    (error: unknown) => ({ adopted: null, error }),
  );
  const checkpoint = await new KeyingCheckpointRepository(
    execSql,
  ).loadAccessManifestCheckpoint(
    "document",
    leg.projection.organizationId,
    served.documentId,
  );
  close();
  return { ...outcome, checkpoint, primed };
}

type Serve = (leg: Leg) => Promise<DocumentWriterProjectionResponse>;
type Target = (leg: Leg) => string;

const created: Serve = async (leg) => leg.writerProjection;
const birthContainer: Target = (leg) => leg.projection.containerId;
const otherContainer: Target = (leg) => leg.sibling.containerId;
const unrelatedContainer: Target = () => "adoption-unrelated-container";

// The document is born in the fixture's root container. A peer then links
// it into the sibling, or moves it there.
const ADOPTED: readonly (readonly [string, string, Serve, Target])[] = [
  [
    "linked",
    "after a peer linked it elsewhere too",
    linkedWriterProjection,
    birthContainer,
  ],
  // The head no longer links the container the create targeted at all.
  [
    "moved",
    "after a peer moved it elsewhere",
    movedWriterProjection,
    birthContainer,
  ],
  // Born elsewhere and since moved into the target: accepted before the
  // birth was read, and still.
  [
    "arrived",
    "that now sits in exactly its target",
    movedWriterProjection,
    otherContainer,
  ],
];

test.each(ADOPTED)(
  "a retried create adopts its document (%s) %s",
  async (name, _when, serve, target) => {
    const leg = await linkLegFixture(`adoption-${name}`, "author");
    const served = await serve(leg);
    const outcome = await adopt({
      expectedContainerId: target(leg),
      leg,
      name: `adoption-${name}`,
      served,
    });

    expect(outcome.error).toBeNull();
    expect(outcome.adopted?.documentId).toBe(served.documentId);
    expect(outcome.adopted?.writerProjection).toBe(served);
    expect(
      JSON.parse(outcome.adopted?.persistedState.documentManifestBundle ?? ""),
    ).toEqual(JSON.parse(JSON.stringify(served.documentManifest)));
    expect(outcome.primed).toEqual([served]);
    expect(outcome.checkpoint?.manifestHash).toBe(
      served.documentManifest.manifestHash,
    );
  },
);

const REFUSED: readonly (readonly [string, string, Serve, Target])[] = [
  ["created", "born in another container", created, unrelatedContainer],
  [
    "linked",
    "born in and linked into other containers",
    linkedWriterProjection,
    unrelatedContainer,
  ],
  [
    "moved",
    "born in and moved to other containers",
    movedWriterProjection,
    unrelatedContainer,
  ],
  // The sibling is neither where it was born nor the whole of where it is.
  [
    "beside",
    "linked into its target beside another",
    linkedWriterProjection,
    otherContainer,
  ],
];

test.each(REFUSED)(
  "a retried create refuses a document (%s) %s",
  async (name, _why, serve, target) => {
    const leg = await linkLegFixture(`adoption-refused-${name}`, "author");
    const outcome = await adopt({
      expectedContainerId: target(leg),
      leg,
      name: `adoption-refused-${name}`,
      served: await serve(leg),
    });

    expect(String(outcome.error)).toContain(
      "Document create conflict belongs to another container or organization",
    );
    expect(outcome.adopted).toBeNull();
    expect(outcome.primed).toEqual([]);
    // Refused before verification could pin the document's checkpoint.
    expect(outcome.checkpoint).toBeNull();
  },
);

// A refusal says the author lost access and reaches the write queue. A read
// that merely failed is retried on a later pass without surfacing.
test.each([
  [403, "Forbidden", true, 1],
  [503, "Service Unavailable", true, 0],
  // A refusal that arrives after its caller's scope ended records nothing.
  [403, "Forbidden", false, 0],
] as const)(
  "a retried create whose read of its document answers %i %s (caller current: %p) reaches the write queue %i time(s)",
  async (status, statusText, current, expected) => {
    const name = `adoption-unreadable-${status}-${current}`;
    const leg = await linkLegFixture(name, "author");
    const { close, execSql } = await createTestExecSql(name);
    const refusal = {
      kind: "http" as const,
      message: `POST /documents/writer-projections/query: ${status} ${statusText}`,
      method: "POST" as const,
      ok: false as const,
      path: "/documents/writer-projections/query",
      status,
      statusText,
    };
    const reported: unknown[] = [];
    let reports = 0;
    try {
      const adopted = await adoptExistingRemoteDocument({
        apiClient: createMockApiClient({
          getDocumentWriterProjectionResult: async () => ({
            ...refusal,
            report: () => {
              reports += 1;
            },
          }),
        }),
        documentId: leg.writerProjection.documentId,
        execSql,
        expectedContainerId: leg.projection.containerId,
        expectedOrganizationId: leg.projection.organizationId,
        expectedSignerUserId: leg.author.signerUserId,
        onTerminalSubmitFailure: (failure) => {
          reported.push(failure);
        },
        resolveProjectionUserKey: leg.resolveProjectionUserKey,
        stillCurrent: () => current,
        targetSecretKey: leg.keyPair.secretKey,
      });

      expect(adopted).toBeNull();
      expect(reported).toMatchObject(expected === 1 ? [refusal] : []);
      expect(reports).toBe(expected);
    } finally {
      close();
    }
  },
);
