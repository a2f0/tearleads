import {
  deriveStableDocumentId,
  type StoredDocumentKind,
} from "@tearleads/client-sdk";
import { bytesToHex, hmacSha256 } from "@tearleads/crypto";
import type { CliSession } from "./session";

/** One document a restore creates, in the folder made for its source. */
export interface RestoreDocument {
  readonly folderId: string;
  readonly kind: StoredDocumentKind;
  /** Only the fields with a value; blank ones are left unwritten. */
  readonly fields: Readonly<Record<string, string>>;
  readonly rows: ReadonlyArray<Readonly<Record<string, string>>>;
  /** The item's identity in its source, which keys its document id. */
  readonly sourceId: string;
}

/**
 * One document id per item of this restore: keyed by the restore folder, so
 * two restores never collide, and by the item's position, so a source that
 * repeats an identity still gets distinct documents.
 */
async function restoreDocumentId(
  signingPrivateKey: Uint8Array,
  scope: string,
  restoreFolderId: string,
  ordinal: number,
  sourceId: string,
): Promise<string> {
  const localId = bytesToHex(
    hmacSha256(
      signingPrivateKey,
      `${scope}/${restoreFolderId}/${ordinal}/${sourceId}`,
    ),
  );
  return deriveStableDocumentId(localId);
}

async function createDocument(
  session: CliSession,
  document: RestoreDocument,
  documentId: string,
): Promise<void> {
  const receipt = await session.sdk.documents.createSeeded({
    containerId: document.folderId,
    documentId,
    initialDocumentKind: document.kind,
    initialRows: document.rows,
    initialStructuredFields: document.fields,
    onRecoveredStaleTarget: () =>
      session.recordExpectedSeedFailure("recovered stale target"),
  });
  if (receipt === "purged") throw new Error("it was refused as deleted.");
}

/**
 * Creates each document in its folder, in order, as a single online create
 * the API acknowledges. Traces and errors name a document by its position
 * ("passcode 3 of 5"), never by its title or source: those are the user's
 * data. Returns how many it created.
 */
export async function createRestoredDocuments(
  session: CliSession,
  input: {
    readonly documents: readonly RestoreDocument[];
    /** What a document is called in traces and errors, such as "passcode". */
    readonly noun: string;
    readonly restoreFolderId: string;
    /** Separates this restore's document ids from another's. */
    readonly scope: string;
    readonly signingPrivateKey: Uint8Array;
  },
): Promise<number> {
  const total = input.documents.length;
  let created = 0;
  for (const document of input.documents) {
    const ordinal = created + 1;
    const documentId = await restoreDocumentId(
      input.signingPrivateKey,
      input.scope,
      input.restoreFolderId,
      ordinal,
      document.sourceId,
    );
    const label = `${input.noun} ${ordinal} of ${total}`;
    await session.tracer.span(`create ${label}`, () =>
      createDocument(session, document, documentId).catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`Could not restore ${label}: ${reason}`, {
          cause: error,
        });
      }),
    );
    created = ordinal;
  }
  session.assertNoFailures();
  return created;
}
