import { resolve } from "node:path";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/continuity";
import { resolveSeedAccount } from "@tearleads/app-domain/seed";
import type { ContainerNode, DocumentSnapshot } from "@tearleads/client-sdk";
import {
  checkMatrixSecretsTarget,
  type MatrixSecretsOutputFile,
  type MatrixSecretsOutputFolder,
  writeMatrixSecrets,
} from "@tearleads/matrix-secrets";
import type { CommandInput, MatrixSecretsExportOptions } from "../cliContext";
import {
  exportSubtree,
  selectExportFolder,
} from "../matrix-secrets/exportFolder";
import {
  type SecretDocument,
  type SecretFile,
  secretFile,
} from "../matrix-secrets/secretFiles";
import { plural } from "../plural";
import { printable } from "../printable";
import { readFolderDocuments } from "../readFolderDocuments";
import { apiLabel, requireCredential, withCredential } from "./account";

// Inside the CLI's 65-minute limit, like a backup's sync.
const EXPORT_TIMEOUT_MS = 55 * 60_000;
interface ExportedTree {
  readonly folder: ContainerNode;
  /** The exported folder's contents, with the files to write. */
  readonly root: MatrixSecretsOutputFolder;
  readonly counts: {
    envFiles: number;
    folders: number;
    notFiles: number;
    passcodes: number;
  };
  /** Documents that cannot be written, by their path in the export. */
  readonly problems: string[];
}

function requireExportOptions(input: CommandInput): MatrixSecretsExportOptions {
  if (!input.matrixSecretsExport) {
    throw new Error("export-matrix-secrets needs a folder to export into.");
  }
  return input.matrixSecretsExport;
}

function secretDocument(snapshot: DocumentSnapshot): SecretDocument {
  return {
    fields: snapshot.structuredFields,
    kind: snapshot.documentKind,
    rows: snapshot.rows.map((row) => row.fields),
  };
}

function childPath(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name;
}

/** Counts a document's file, or records why it cannot be written. */
function tally(
  file: SecretFile,
  path: string,
  { counts, problems }: Pick<ExportedTree, "counts" | "problems">,
): MatrixSecretsOutputFile[] {
  switch (file.status) {
    case "env-file":
      counts.envFiles += 1;
      return [file.file];
    case "passcode":
      counts.passcodes += 1;
      return [file.file];
    case "not-a-file":
      counts.notFiles += 1;
      return [];
    case "unwritable":
      problems.push(
        `${childPath(path, file.name || "(no name)")}: ${file.problem}.`,
      );
      return [];
  }
}

/** The folder and its documents as the tree to write, counting as it goes. */
function exportTree(
  subtree: readonly ContainerNode[],
  documents: ReadonlyMap<string, readonly DocumentSnapshot[]>,
): ExportedTree {
  const [top] = subtree;
  if (!top) throw new Error("The export has no folder.");
  const tallies: Pick<ExportedTree, "counts" | "problems"> = {
    counts: { envFiles: 0, folders: 0, notFiles: 0, passcodes: 0 },
    problems: [],
  };
  const build = (node: ContainerNode, path: string) => {
    tallies.counts.folders += 1;
    const files = (documents.get(node.id) ?? []).flatMap((snapshot) =>
      tally(secretFile(secretDocument(snapshot)), path, tallies),
    );
    const folders: MatrixSecretsOutputFolder[] = subtree
      .filter((child) => child.parentId === node.id)
      .map((child) => build(child, childPath(path, child.name)));
    return { files, folders, name: node.name };
  };
  return { ...tallies, folder: top, root: build(top, "") };
}

function reportExport(
  input: CommandInput,
  directory: string,
  { counts, folder }: ExportedTree,
) {
  input.context.stdout(
    printable(
      `Exported ${plural(counts.envFiles, ".env file")} and ${plural(counts.passcodes, "other file")} in ${plural(counts.folders, "folder")} from "${folder.name}" (${folder.id}) on ${apiLabel(input)} to ${directory}.`,
    ),
  );
  if (counts.notFiles > 0) {
    const [noun, verb] =
      counts.notFiles === 1 ? ["document", "is"] : ["documents", "are"];
    input.context.stdout(
      `Left out ${counts.notFiles} ${noun} that ${verb} not a .env file or a passcode with Contents.`,
    );
  }
}

/**
 * Writes a folder of the signed-in account, as `restore-matrix-secrets`
 * made it, back out as a matrix-secrets folder: one directory per folder,
 * one `.env` file per `.env` document, and one file per passcode with a
 * `Contents` attribute. The directory must be new or empty; nothing is
 * written if any document cannot be.
 */
export async function exportMatrixSecrets(input: CommandInput): Promise<void> {
  const options = requireExportOptions(input);
  const directory = resolve(options.directory);
  // Check before signing in, so a full folder costs no session.
  const target = await checkMatrixSecretsTarget(directory);
  const credential = await requireCredential(input);
  const tree = await withCredential(
    input,
    credential,
    async (session) => {
      const account = await resolveSeedAccount(
        session,
        input.organizationId,
        "export-matrix-secrets",
      );
      const subtree = exportSubtree(
        account.folders,
        selectExportFolder(
          account,
          options.folderName ?? target.name,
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
      return exportTree(subtree, documents);
    },
    {
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      // From an empty device each folder's listing is a full one; a saved
      // store's would hold only what changed since its last run.
      ephemeral: true,
      automaticSessionRenewal: false,
    },
  );
  if (tree.problems.length > 0) {
    for (const problem of tree.problems) {
      input.context.stderr(printable(`Cannot write ${problem}`));
    }
    throw new Error(
      `Nothing was written to ${directory}: fix ${plural(tree.problems.length, "document")} in the app, then run the export again.`,
    );
  }
  await input.tracer.span("write matrix-secrets", () =>
    writeMatrixSecrets(directory, tree.root),
  );
  reportExport(input, directory, tree);
}
