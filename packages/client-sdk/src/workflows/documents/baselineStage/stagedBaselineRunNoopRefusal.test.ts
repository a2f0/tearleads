import { expect, test } from "bun:test";
import { createDocument, exportFullHistorySnapshot } from "@tearleads/loro";
import type { DocumentOutgoingUpdate } from "@tearleads/validators/request";
import { DOCUMENT_BASELINE_STAGE_ERROR_CODES } from "@tearleads/validators/response";
import type { DocumentBaselineStageApi } from "../../../data/documents/shared/sync/baselineStageApi";
import type { DocumentSyncPreparedUpdate } from "../../../data/documents/shared/sync/documentSyncTypes";
import { DocumentRotationBaselineStageError } from "./rotationBaselineErrors";
import type { RotationBaselineSigner } from "./rotationBaselineSigner";
import { writeRotationBaseline } from "./rotationBaselineWriter";

const signer: RotationBaselineSigner = {
  identity: "signer-1",
  sign: async (
    update: DocumentSyncPreparedUpdate,
  ): Promise<DocumentOutgoingUpdate> => ({
    dependencyVersionVector: update.dependencyVersionVector,
    encryptedData: update.encryptedData,
    id: update.id,
    partialEndVersionVector: update.partialEndVersionVector,
    partialStartVersionVector: update.partialStartVersionVector,
    plaintextHash: update.plaintextHash,
    writeHeader: {
      ciphertextHash: update.ciphertextHash,
      metadataHash: update.metadataHash,
    },
  }),
};

test("a coded baseline-stage refusal that is a no-op in the current state aborts instead of looping infinitely", async () => {
  const document = await createDocument("noop-refusal");
  document.getText("text").insert(0, "a".repeat(4096));
  document.commit();

  let openCalls = 0;
  let stageCalls = 0;
  let abandonCalls = 0;
  const api: DocumentBaselineStageApi = {
    abandonDocumentBaselineStageResult: async (_docId, baselineId) => {
      abandonCalls += 1;
      return { data: { baselineId }, ok: true };
    },
    getDocumentBaselineStageResult: async () => {
      throw new Error("unexpected getDocumentBaselineStageResult");
    },
    openDocumentBaselineStageResult: async (docId, input) => {
      openCalls += 1;
      return {
        data: {
          baselineId: input.baselineId,
          contentKeyCommitment: input.contentKeyCommitment,
          contentKeyEpoch: input.contentKeyEpoch,
          documentId: docId,
          expiresAt: "2099-01-01T00:00:00.000Z",
          nextSegmentIndex: 0,
          segmentsDigest: "0".repeat(64),
          stagedBytes: 0,
        },
        ok: true,
      };
    },
    resignDocumentBaselineSegmentHeaderResult: async () => {
      throw new Error("unexpected resignDocumentBaselineSegmentHeaderResult");
    },
    stageDocumentBaselineSegmentResult: async () => {
      stageCalls += 1;
      // `baseline_stage_headers_stale` is ignored by the state machine in
      // `staging` status; without the no-op guard this loops forever and
      // consumes/drops segments.
      return {
        code: DOCUMENT_BASELINE_STAGE_ERROR_CODES.headersStale,
        message: "Staged headers are stale",
        ok: false,
        status: 409,
      };
    },
  };

  const failure = await writeRotationBaseline({
    api,
    contentKey: crypto.getRandomValues(new Uint8Array(32)),
    contentKeyEpoch: 2,
    documentId: crypto.randomUUID(),
    execSql: undefined,
    inlineCharacters: 1,
    keyTargets: [],
    organizationId: crypto.randomUUID(),
    plan: { linkSetEvent: undefined, signedAt: "2026-07-26T00:00:00.000Z" },
    purpose: "No-op refusal test",
    segmentSizes: { maxBytes: 1024, targetBytes: 256 },
    signer,
    snapshot: exportFullHistorySnapshot(document),
  }).catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(DocumentRotationBaselineStageError);
  expect(openCalls).toBe(1);
  expect(stageCalls).toBe(1);
  expect(abandonCalls).toBe(1);
});
