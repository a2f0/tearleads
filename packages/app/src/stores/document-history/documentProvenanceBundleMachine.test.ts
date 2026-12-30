import { expect, test } from "bun:test";
import type { VerifiedProvenanceBundleSummary } from "./documentProvenanceBundle";
import {
  IDLE_DOCUMENT_PROVENANCE_BUNDLE,
  transitionDocumentProvenanceBundle,
} from "./documentProvenanceBundleMachine";

const PINNED_REPORT: VerifiedProvenanceBundleSummary = {
  apiOrigin: "https://api.tearleads.test",
  contributors: [],
  documentId: "doc-1",
  exportedAt: "2026-06-01T00:03:05.000Z",
  logs: [],
  organizationId: "org-1",
  replayedOpCount: 1,
  replayedPeerCount: 1,
  status: "verified",
  updates: [],
  usedEmbeddedTrustManifest: false,
  verifiedLeafCount: 4,
};

const UNPINNED_REPORT: VerifiedProvenanceBundleSummary = {
  ...PINNED_REPORT,
  status: "verified_unpinned",
  usedEmbeddedTrustManifest: true,
};

test("transitions through export and ignores stale run completions after immediate offline failure", () => {
  const exporting = transitionDocumentProvenanceBundle(
    IDLE_DOCUMENT_PROVENANCE_BUNDLE,
    { runId: 1, type: "start_export" },
  );
  expect(exporting).toEqual({ runId: 1, status: "exporting" });

  // Offline click cancels run 1 and emits immediate error; late run 1 completion is ignored.
  const offlineError = transitionDocumentProvenanceBundle(exporting, {
    action: "export",
    message: "Can't export a witnessed .tlproof bundle while offline.",
    type: "fail_immediately",
  });
  expect(offlineError).toEqual({
    action: "export",
    message: "Can't export a witnessed .tlproof bundle while offline.",
    status: "error",
  });
  expect(
    transitionDocumentProvenanceBundle(offlineError, {
      fileName: "doc-1.tlproof",
      report: PINNED_REPORT,
      runId: 1,
      type: "export_succeeded",
    }),
  ).toBe(offlineError);

  const exporting2 = transitionDocumentProvenanceBundle(offlineError, {
    runId: 2,
    type: "start_export",
  });
  expect(
    transitionDocumentProvenanceBundle(exporting2, {
      fileName: "doc-1.tlproof",
      report: PINNED_REPORT,
      runId: 1,
      type: "export_succeeded",
    }),
  ).toBe(exporting2);
  expect(
    transitionDocumentProvenanceBundle(exporting2, {
      fileName: "doc-1.tlproof",
      report: PINNED_REPORT,
      runId: 2,
      type: "export_succeeded",
    }),
  ).toEqual({
    fileName: "doc-1.tlproof",
    report: PINNED_REPORT,
    status: "exported",
  });
});

test("distinguishes verified vs verified_unpinned and enforces runId on verify transitions", () => {
  const verifying1 = transitionDocumentProvenanceBundle(
    IDLE_DOCUMENT_PROVENANCE_BUNDLE,
    { fileName: "a.tlproof", runId: 1, type: "start_verify" },
  );
  const pinned = transitionDocumentProvenanceBundle(verifying1, {
    fileName: "a.tlproof",
    report: PINNED_REPORT,
    runId: 1,
    type: "verify_succeeded",
  });
  expect(pinned).toEqual({
    fileName: "a.tlproof",
    report: PINNED_REPORT,
    status: "verified",
  });

  const verifying2 = transitionDocumentProvenanceBundle(pinned, {
    fileName: "b.tlproof",
    runId: 2,
    type: "start_verify",
  });
  expect(
    transitionDocumentProvenanceBundle(verifying2, {
      message: "stale failure",
      runId: 1,
      type: "verify_failed",
    }),
  ).toBe(verifying2);
  const unpinned = transitionDocumentProvenanceBundle(verifying2, {
    fileName: "b.tlproof",
    report: UNPINNED_REPORT,
    runId: 2,
    type: "verify_succeeded",
  });
  expect(unpinned).toEqual({
    fileName: "b.tlproof",
    report: UNPINNED_REPORT,
    status: "verified_unpinned",
  });
  expect(
    transitionDocumentProvenanceBundle(unpinned, { type: "reset" }),
  ).toEqual(IDLE_DOCUMENT_PROVENANCE_BUNDLE);
});
