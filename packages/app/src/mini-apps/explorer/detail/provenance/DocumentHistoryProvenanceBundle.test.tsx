import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import {
  parseVerifiedProvenanceBundleReport,
  type VerifiedProvenanceBundleSummary,
} from "../../../../stores/document-history/documentProvenanceBundle";
import type { DocumentProvenanceBundleState } from "../../../../stores/document-history/documentProvenanceBundleMachine";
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
  status: "verified",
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
      writerKeyFingerprint: "abcdef1234567890abcdef1234567890",
      writerUserId: "alice-user",
    },
  ],
  usedEmbeddedTrustManifest: false,
  verifiedLeafCount: 5,
};

const SAMPLE_UNPINNED_REPORT: VerifiedProvenanceBundleSummary = {
  ...SAMPLE_REPORT,
  status: "verified_unpinned",
  usedEmbeddedTrustManifest: true,
};

function renderControls(
  state: DocumentProvenanceBundleState,
  openDocumentId: string | null = "doc-1",
) {
  let exportClicks = 0;
  let resetClicks = 0;
  const verifiedFiles: string[] = [];
  const view = render(
    <DocumentHistoryProvenanceBundle
      provenance={{
        exportBundle: () => {
          exportClicks += 1;
        },
        openDocumentId,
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

test("parseVerifiedProvenanceBundleReport parses pinned and unpinned JSON and rejects mismatched status", () => {
  expect(parseVerifiedProvenanceBundleReport(SAMPLE_REPORT)).toEqual(
    SAMPLE_REPORT,
  );
  expect(parseVerifiedProvenanceBundleReport(SAMPLE_UNPINNED_REPORT)).toEqual(
    SAMPLE_UNPINNED_REPORT,
  );
  expect(
    parseVerifiedProvenanceBundleReport({
      ...SAMPLE_REPORT,
      usedEmbeddedTrustManifest: true,
    }),
  ).toBeNull();
  expect(parseVerifiedProvenanceBundleReport(null)).toBeNull();
  expect(
    parseVerifiedProvenanceBundleReport({ documentId: "doc-1" }),
  ).toBeNull();
});

test("triggers export and offline file verification actions and displays sensitivity notice", () => {
  const view = renderControls({ status: "idle" });
  expect(view.container.textContent).toContain(
    "plaintext document history and epoch content encryption keys",
  );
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

test("renders pinned verified report, warning banner for verified_unpinned, and tamper errors", () => {
  const verifiedView = renderControls({
    fileName: "doc-1.tlproof",
    report: SAMPLE_REPORT,
    status: "verified",
  });
  const text = verifiedView.container.textContent ?? "";
  expect(text).toContain("Verified doc-1.tlproof offline.");
  expect(text).toContain("pinned trust manifest");
  expect(text).toContain("doc-1 (org org-1)");
  expect(text).toContain("alice-user (abcdef123456, 12 ops)");
  expect(text).toContain(
    "transparency.tearleads.com/v1/local (tree 5, quorum 1/1)",
  );
  expect(text).toContain(
    "1 update(s), 5 witnessed leaf(s), 2 replayed peer(s).",
  );
  expect(text).toContain("Write-ACL policy is not evaluated offline");
  expect(text).toContain("Complete only through sequence 1");
  expect(
    verifiedView.container.querySelector('[data-notice-tone="warning"]'),
  ).toBeNull();
  fireEvent.click(verifiedView.getByRole("button", { name: "Dismiss" }));
  expect(verifiedView.getResetClicks()).toBe(1);

  cleanup();
  const mismatchView = renderControls(
    {
      fileName: "doc-1.tlproof",
      report: SAMPLE_REPORT,
      status: "verified",
    },
    "doc-other",
  );
  const mismatchBanner = mismatchView.container.querySelector(
    '[data-notice-tone="warning"]',
  );
  expect(mismatchBanner).not.toBeNull();
  expect(mismatchBanner?.textContent).toContain(
    "Bundle belongs to a different document",
  );
  expect(mismatchBanner?.textContent).toContain("doc-1");
  expect(mismatchBanner?.textContent).toContain("doc-other");

  cleanup();
  const unpinnedView = renderControls({
    fileName: "external.tlproof",
    report: SAMPLE_UNPINNED_REPORT,
    status: "verified_unpinned",
  });
  const warningBanner = unpinnedView.container.querySelector(
    '[data-notice-tone="warning"]',
  );
  expect(warningBanner).not.toBeNull();
  expect(warningBanner?.textContent).toContain(
    "Verified external.tlproof offline (unpinned trust manifest).",
  );
  expect(warningBanner?.textContent).toContain("embedded trust manifest");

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
