import { expect, test } from "bun:test";
import { createReconciledDocumentContentPuller } from "./reconciledDocumentContentPull";

function summary(input: { documentId: string | null; updatedAt: string }) {
  return {
    containerId: "summary-home",
    documentId: input.documentId,
    id: `local-${input.documentId ?? "draft"}`,
    title: input.documentId ?? "draft",
    updatedAt: input.updatedAt,
  };
}

test("keeps passive reconciliation lazy for ordinary and system containers alike", () => {
  const registeredPulls: Array<{ documentId: string; localId: string }> = [];
  const pull = createReconciledDocumentContentPuller({
    requestRegisteredDocumentRemoteSync: (localId, documentId) => {
      registeredPulls.push({ documentId, localId });
    },
  });

  const contact = summary({
    documentId: "contact-1",
    updatedAt: "2026-07-11T12:00:00.000Z",
  });
  const note = summary({
    documentId: "note-1",
    updatedAt: "2026-07-11T12:00:00.000Z",
  });

  pull("contacts", [contact], false);
  pull("root", [note], false);
  expect(registeredPulls).toEqual([]);

  pull("contacts", [contact], true);
  pull("root", [note, summary({ documentId: null, updatedAt: "now" })], true);
  expect(registeredPulls).toEqual([
    { documentId: "contact-1", localId: "local-contact-1" },
    { documentId: "note-1", localId: "local-note-1" },
  ]);
});

test("restricts targeted forced refreshes to named remote documents", () => {
  const registeredPulls: string[] = [];
  const pull = createReconciledDocumentContentPuller({
    requestRegisteredDocumentRemoteSync: (_localId, documentId) => {
      registeredPulls.push(documentId);
    },
  });

  pull(
    "root",
    [
      summary({ documentId: "doc-1", updatedAt: "2026-07-11T12:00:00.000Z" }),
      summary({ documentId: "doc-2", updatedAt: "2026-07-11T12:00:00.000Z" }),
    ],
    true,
    new Set(["doc-2"]),
  );

  expect(registeredPulls).toEqual(["doc-2"]);
});
