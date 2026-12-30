import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import {
  type DocumentProvenanceBundleState,
  parseVerifiedProvenanceBundleReport,
  type VerifiedProvenanceBundleSummary,
} from "../../../../stores/document-history/documentProvenanceBundle";
import { DocumentHistoryProvenanceBundle } from "./DocumentHistoryProvenanceBundle";

afterEach(cleanup);

const SAMPLE_REPORT: VerifiedProvenanceBundleSummary = {
  apiOrigin: "https://api.tearleads.test",
  contributors: [
    {
      authorUserIds: ["alice-user"],
      opCount: 12,
      spanCount: 2,
      writerKeyFingerprint: "abcdef1234567890abcdef1234567890",
      writerUserId: "alice-user",
    },
  ],
  documentId: "doc-1",
  exportedAt: "2026-06-01T00:03:05.000Z",
  logs: [
    {
      logId: "transparency.tearleads.com/v1/local",
      quorumTimestampUnixSeconds: 1_780_272_180,
      requiredWitnesses: 1,
      verifiedLeafCount: 5,
      verifiedWitnessIds: ["witness.tearleads.test"],
      witnessedLogRoot: "aa".repeat(32),
      witnessedTreeSize: 5,
    },
  ],
  organizationId: "org-1",
  replayedOpCount: 12,
  replayedPeerCount: 2,
  updates: [
    {
      causalDependencyUpdateIds: [],
      contentKeyEpoch: 1,
      sequence: 1,
      signedAt: "2026-06-01T00:01:00.000Z",
      transparencyLeafIndex: 3,
      transparencyLogId: "transparency.tearleads.com/v1/local",
      updateId: "u-1",
      witnessedUpperBoundUnixSeconds: 1_780_272_060,
      writerDeviceId: "device:dev-1:hash1",
      writerDeviceLabel: "Laptop",
      writerKeyFingerprint: "abcdef1234567890abcdef1234567890",
      writerUserId: "alice-user",
    },
  ],
  usedEmbeddedTrustManifest: true,
  verifiedLeafCount: 5,
};

function renderControls(state: DocumentProvenanceBundleState) {
  let exportClicks = 0;
  let resetClicks = 0;
  const verifiedFiles: string[] = [];
  const view = render(
    <DocumentHistoryProvenanceBundle
      provenance={{
        exportBundle: () => {
          exportClicks += 1;
        },
        reset: () => {
          resetClicks += 1;
        },
        state,
        verifyBundleFile: (file) => {
          verifiedFiles.push(file.name);
        },
      }}
    />,
  );
  return {
    ...view,
    getExportClicks: () => exportClicks,
    getResetClicks: () => resetClicks,
    verifiedFiles,
  };
}

test("parseVerifiedProvenanceBundleReport parses valid JSON and rejects malformed input", () => {
  expect(parseVerifiedProvenanceBundleReport(SAMPLE_REPORT)).toEqual(
    SAMPLE_REPORT,
  );
  expect(parseVerifiedProvenanceBundleReport(null)).toBeNull();
  expect(
    parseVerifiedProvenanceBundleReport({ documentId: "doc-1" }),
  ).toBeNull();
});

test("triggers export and offline file verification actions", () => {
  const view = renderControls({ status: "idle" });
  fireEvent.click(view.getByRole("button", { name: "Export .tlproof" }));
  expect(view.getExportClicks()).toBe(1);

  const input = view.container.querySelector('input[type="file"]');
  expect(input).not.toBeNull();
  const file = new File(["{}"], "sample.tlproof", { type: "application/json" });
  if (input !== null) {
    fireEvent.change(input, { target: { files: [file] } });
  }
  expect(view.verifiedFiles).toEqual(["sample.tlproof"]);
});

test("renders verified contributors, log quorum, witnessed upper bounds, and tamper errors", () => {
  const verifiedView = renderControls({
    fileName: "doc-1.tlproof",
    report: SAMPLE_REPORT,
    status: "verified",
  });
  const text = verifiedView.container.textContent ?? "";
  expect(text).toContain("Verified doc-1.tlproof offline.");
  expect(text).toContain("embedded trust manifest");
  expect(text).toContain("alice-user (abcdef123456, 12 ops)");
  expect(text).toContain(
    "transparency.tearleads.com/v1/local (tree 5, quorum 1/1)",
  );
  expect(text).toContain(
    "1 update(s), 5 witnessed leaf(s), 2 replayed peer(s).",
  );
  fireEvent.click(verifiedView.getByRole("button", { name: "Dismiss" }));
  expect(verifiedView.getResetClicks()).toBe(1);

  cleanup();
  const errorView = renderControls({
    action: "verify",
    message: "write header ML-DSA-87 signature verification failed",
    status: "error",
  });
  expect(errorView.getByRole("status").textContent).toBe(
    "write header ML-DSA-87 signature verification failed",
  );
});
