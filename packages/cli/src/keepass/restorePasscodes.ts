import { PASSCODE_DOCUMENT_KIND } from "@tearleads/app-domain/passcode";
import type { KeepassGroup } from "@tearleads/keepass";
import { createRestoredDocuments } from "../restoreDocuments";
import type { RestoredFolder } from "../restoreFolders";
import type { CliSession } from "../session";
import { passcodeFromEntry } from "./passcodeFromEntry";

/**
 * Creates one passcode per entry, each in its group's folder, as a single
 * online create the API acknowledges. Returns how many it created.
 */
export async function createRestoredPasscodes(
  session: CliSession,
  input: {
    readonly groups: readonly RestoredFolder<KeepassGroup>[];
    readonly signingPrivateKey: Uint8Array;
  },
): Promise<number> {
  const restoreFolderId = input.groups[0]?.folderId;
  if (!restoreFolderId) throw new Error("The restore has no folder.");
  const documents = input.groups.flatMap(({ folderId, source }) =>
    source.entries.map((entry) => {
      const content = passcodeFromEntry(entry);
      return {
        fields: content.fields,
        folderId,
        kind: PASSCODE_DOCUMENT_KIND,
        rows: content.rows,
        sourceId: entry.id,
      };
    }),
  );
  return createRestoredDocuments(session, {
    documents,
    noun: "passcode",
    restoreFolderId,
    scope: "tearleads.keepass",
    signingPrivateKey: input.signingPrivateKey,
  });
}
