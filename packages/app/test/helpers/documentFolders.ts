import type {
  DocumentSummary,
  LocalProjectionSnapshot,
} from "@tearleads/client-sdk";

type DocumentFolders = NonNullable<LocalProjectionSnapshot["documentFolders"]>;

/** What the engine's fingerprints say about `documents`, as plain text. */
export function fingerprintDocumentFolders(
  documents: ReadonlyMap<string | null, ReadonlyArray<DocumentSummary>>,
): DocumentFolders {
  const joined = (
    rows: ReadonlyArray<DocumentSummary>,
    read: (row: DocumentSummary) => unknown,
  ) =>
    rows
      .map((row) => JSON.stringify(read(row)))
      .sort()
      .join();
  return new Map(
    Array.from(documents).flatMap(([containerId, rows]) =>
      rows.length === 0
        ? []
        : [
            [
              containerId,
              {
                content: joined(rows, (row) => row),
                documentCount: rows.length,
                identities: joined(rows, (row) => [
                  row.id,
                  row.documentId,
                  row.containerId,
                ]),
                members: joined(rows, (row) => row.id),
                sync: "",
              },
            ] as const,
          ],
    ),
  );
}
