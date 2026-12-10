import { basename, extname, resolve } from "node:path";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/continuity";
import { PASSCODE_DOCUMENT_KIND } from "@tearleads/app-domain/passcode";
import { resolveSeedAccount } from "@tearleads/app-domain/seed";
import type { ContainerNode, DocumentSnapshot } from "@tearleads/client-sdk";
import {
  type KeepassOutputEntry,
  type KeepassOutputGroup,
  writeKeepassDatabase,
} from "@tearleads/keepass";
import type {
  CliContext,
  CommandInput,
  KeepassExportOptions,
} from "../cliContext";
import { childPath, exportSubtree, selectExportFolder } from "../exportFolder";
import { entryFromPasscode, keepassUuid } from "../keepass/entryFromPasscode";
import { checkKeepassTarget, writeKeepassFile } from "../keepass/keepassFile";
import { plural } from "../plural";
import { printable } from "../printable";
import { readFolderDocuments } from "../readFolderDocuments";
import { apiLabel, requireCredential, withCredential } from "./account";

// Inside the CLI's 65-minute limit, like a backup's sync.
const EXPORT_TIMEOUT_MS = 55 * 60_000;

interface ExportedDatabase {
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

function requireExportOptions(input: CommandInput): KeepassExportOptions {
  if (!input.keepassExport) {
    throw new Error("export-keepass needs a .kdbx file to export into.");
  }
  return input.keepassExport;
}

/** Asks for the new database's password, twice on a terminal. */
async function readNewMasterPassword(context: CliContext): Promise<string> {
  const password = await context.readPassword("New master password: ");
  if (!password) {
    throw new Error("Enter a master password for the new database.");
  }
  if (context.stdinIsTerminal) {
    const confirmation = await context.readPassword(
      "Confirm master password: ",
    );
    if (confirmation !== password) {
      throw new Error("The master passwords do not match.");
    }
  }
  return password;
}

/** The folder and its passcodes as a group tree, counting as it goes. */
function exportDatabase(
  subtree: readonly ContainerNode[],
  documents: ReadonlyMap<string, readonly DocumentSnapshot[]>,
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

function reportExport(
  input: CommandInput,
  file: string,
  { counts, folder }: ExportedDatabase,
) {
  input.context.stdout(
    printable(
      `Exported ${plural(counts.passcodes, "passcode")} in ${plural(counts.folders, "folder")} from "${folder.name}" (${folder.id}) on ${apiLabel(input)} to ${file}.`,
    ),
  );
  const leftOut = [
    counts.notPasscodes
      ? `${plural(counts.notPasscodes, "document")} that ${counts.notPasscodes === 1 ? "is" : "are"} not a passcode`
      : null,
    counts.attachments
      ? `${plural(counts.attachments, "attachment")} (not exported yet)`
      : null,
  ].filter((part) => part !== null);
  if (leftOut.length > 0) {
    input.context.stdout(`Left out: ${leftOut.join(", ")}.`);
  }
}

/**
 * Writes a folder of the signed-in account as a new KeePass database: the
 * folder is the root group, each folder beneath it a group, and each
 * passcode an entry. Nothing is written if any passcode cannot be, and an
 * existing file is never overwritten.
 */
export async function exportKeepass(input: CommandInput): Promise<void> {
  const options = requireExportOptions(input);
  const { context, tracer } = input;
  const file = resolve(options.file);
  // Check before signing in, so an existing file costs no session.
  await checkKeepassTarget(file);
  if (input.keyFromStdin && !context.stdinIsTerminal) {
    throw new Error(
      "export-keepass --key-stdin reads the recovery key and then the new master password, so it needs a terminal: piped stdin carries only one of them.",
    );
  }
  const credential = await requireCredential(input);
  // Ask before signing in, so a mistyped confirmation costs no session.
  const password = await readNewMasterPassword(context);
  const database = await withCredential(
    input,
    credential,
    async (session) => {
      const account = await resolveSeedAccount(
        session,
        input.organizationId,
        "export-keepass",
      );
      const subtree = exportSubtree(
        account.folders,
        selectExportFolder(
          account,
          options.folderName ?? basename(file, extname(file)),
          apiLabel(input),
        ),
      );
      const documents = await readFolderDocuments(
        session,
        subtree.map((node) => node.id),
        AbortSignal.any([
          AbortSignal.timeout(EXPORT_TIMEOUT_MS),
          session.signal,
        ]),
      );
      return exportDatabase(subtree, documents);
    },
    {
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      // From an empty device each folder's listing is a full one; a saved
      // store's would hold only what changed since its last run.
      ephemeral: true,
      automaticSessionRenewal: false,
    },
  );
  if (database.problems.length > 0) {
    for (const problem of database.problems) {
      context.stderr(printable(`Cannot write ${problem}`));
    }
    throw new Error(
      `Nothing was written to ${file}: fix ${plural(database.problems.length, "passcode")} in the app, then run the export again.`,
    );
  }
  const bytes = await tracer.span("encrypt KeePass database", () =>
    writeKeepassDatabase(database.root, {
      name: database.folder.name,
      password,
    }),
  );
  await tracer.span("write KeePass database", () =>
    writeKeepassFile(file, bytes),
  );
  reportExport(input, file, database);
}
