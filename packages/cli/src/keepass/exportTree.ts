import { PASSCODE_DOCUMENT_KIND } from "@tearleads/app-domain/passcode";
import type { ContainerNode, DocumentSnapshot } from "@tearleads/client-sdk";
import type {
  KeepassOutputEntry,
  KeepassOutputGroup,
} from "@tearleads/keepass";
import { childPath } from "../exportFolder";
import { entryFromPasscode, keepassUuid } from "./entryFromPasscode";

/** What an export reads of each document. */
export type ExportedSnapshot = Pick<
  DocumentSnapshot,
  | "attachments"
  | "documentId"
  | "documentKind"
  | "rows"
  | "structuredFields"
  | "title"
>;

export interface ExportedDatabase {
  readonly folder: ContainerNode;
  /** The exported folder as the database's root group. */
  readonly root: KeepassOutputGroup;
  readonly counts: {
    attachments: number;
    folders: number;
    notPasscodes: number;
    passcodes: number;
  };
  /** Passcodes that cannot be written, by their path in the export. */
  readonly problems: string[];
}

/**
 * The folder (the subtree's first node) and its passcodes as a group tree:
 * each folder a group and each passcode an entry, both keyed by their own
 * IDs. Counts what it leaves out, and lists each passcode it cannot write.
 */
export function exportTree(
  subtree: readonly ContainerNode[],
  documents: ReadonlyMap<string, readonly ExportedSnapshot[]>,
): ExportedDatabase {
  const [top] = subtree;
  if (!top) throw new Error("The export has no folder.");
  const counts = { attachments: 0, folders: 0, notPasscodes: 0, passcodes: 0 };
  const problems: string[] = [];
  const build = (node: ContainerNode, path: string): KeepassOutputGroup => {
    counts.folders += 1;
    const entries: KeepassOutputEntry[] = [];
    for (const snapshot of documents.get(node.id) ?? []) {
      if (snapshot.documentKind !== PASSCODE_DOCUMENT_KIND) {
        counts.notPasscodes += 1;
        continue;
      }
      const result = entryFromPasscode({
        documentId: snapshot.documentId,
        fields: snapshot.structuredFields,
        rows: snapshot.rows.map((row) => row.fields),
      });
      if (result.status === "unwritable") {
        problems.push(`${childPath(path, snapshot.title)}: ${result.problem}.`);
        continue;
      }
      counts.passcodes += 1;
      counts.attachments += snapshot.attachments.length;
      entries.push(result.entry);
    }
    const groups = subtree
      .filter((child) => child.parentId === node.id)
      .map((child) => build(child, childPath(path, child.name)));
    return { entries, groups, id: keepassUuid(node.id), name: node.name };
  };
  return { counts, folder: top, problems, root: build(top, "") };
}
