import { persistDocument } from "./persistence";
import type {
  DocumentState,
  DocumentStoreState,
  PersistedDocumentRecord,
} from "./state";
import type { DocumentStoreSyncGeneration } from "./sync/syncGeneration";

export function revalidateDocumentMutationIdentity(input: {
  currentDoc: DocumentState;
  generation: DocumentStoreSyncGeneration;
  state: DocumentStoreState;
}): Promise<PersistedDocumentRecord | null> {
  return persistDocument(
    input.state,
    input.currentDoc,
    {},
    {
      preserveSnapshotStructuredFields: true,
      preserveSnapshotText: true,
    },
    input.generation,
  );
}
