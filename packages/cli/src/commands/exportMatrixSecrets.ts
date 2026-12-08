import { resolve } from "node:path";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/continuity";
import { resolveSeedAccount } from "@tearleads/app-domain/seed";
import type { ContainerNode } from "@tearleads/client-sdk";
import {
  checkMatrixSecretsTarget,
  type MatrixSecretsOutputFile,
  type MatrixSecretsOutputFolder,
  writeMatrixSecrets,
} from "@tearleads/matrix-secrets";
import type { CommandInput, MatrixSecretsExportOptions } from "../cliContext";
import {
  type SecretDocument,
  type SecretFile,
  secretFile,
} from "../matrix-secrets/secretFiles";
import { plural } from "../plural";
import { printable } from "../printable";
import { pullDocument } from "../pullDocument";
import type { CliSession } from "../session";
import { discoverSeedDocuments } from "../verifySeedDownloads";
import { apiLabel, requireCredential, withCredential } from "./account";

// Inside the CLI's 65-minute limit, like a backup's sync.
const EXPORT_TIMEOUT_MS = 55 * 60_000;
const NAMES_PENDING =
  "Some folder names have not reached this device yet; run the export again.";

type Account = Awaited<ReturnType<typeof resolveSeedAccount>>;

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

/**
 * The folder `--name` picks: the one with that ID, else the folder under
 * the root with that name, as a restore names it.
 */
function exportFolder(
  input: CommandInput,
  account: Account,
  selector: string,
): ContainerNode {
  const byId = account.folders.find((node) => node.id === selector);
  if (byId) return byId;
  const underRoot = account.folders.filter(
    (node) => node.parentId === account.rootId && !node.systemSlot,
  );
  // A folder whose metadata has not arrived has a placeholder name.
  const named = underRoot.filter(
    (node) => node.metadataReady !== false && node.name === selector,
  );
  const [only, ...others] = named;
  if (only && others.length === 0) return only;
  if (!only) {
    throw new Error(
      underRoot.some((node) => node.metadataReady === false)
        ? NAMES_PENDING
        : `No folder named "${selector}" under your root on ${apiLabel(input)}; pass --name with the folder's name or ID (tearleads ls lists them).`,
    );
  }
  throw new Error(
    `${named.length} folders under your root are named "${selector}"; pass one's ID with --name: ${named.map((node) => node.id).join(", ")}.`,
  );
}

/** The folder and every folder beneath it, parent first; system folders aside. */
function folderSubtree(
  folders: readonly ContainerNode[],
  top: ContainerNode,
): ContainerNode[] {
  const subtree = [top];
  for (let index = 0; index < subtree.length; index += 1) {
    const parentId = subtree[index]?.id;
    subtree.push(
      ...folders.filter(
        (node) => node.parentId === parentId && !node.systemSlot,
      ),
    );
  }
  if (subtree.some((node) => node.metadataReady === false)) {
    throw new Error(NAMES_PENDING);
  }
  return subtree;
}

/** Every document in the folders, read from the API, by folder. */
async function readDocuments(
  session: CliSession,
  folderIds: readonly string[],
): Promise<Map<string, SecretDocument[]>> {
  const deadline = AbortSignal.any([
    AbortSignal.timeout(EXPORT_TIMEOUT_MS),
    session.signal,
  ]);
  const { sdk, tracer } = session;
  const byFolder = new Map<string, SecretDocument[]>();
  // A document linked into two of the folders is read once.
  const read = new Map<string, SecretDocument>();
  for await (const { containerId, row } of discoverSeedDocuments(
    folderIds,
    (id, onPending) =>
      sdk.containerContents.discoverContainerDocuments(id, {
        onPendingDiscovery: (delay) => {
          tracer.event(`waiting ${delay} ms for document discovery in ${id}`);
          onPending(delay);
        },
      }),
    sdk.containerContents.documentQueries().listLinkedContainerIdsByDocumentIds,
    { signal: deadline },
  )) {
    const { documentId } = row;
    if (!documentId) continue;
    let document = read.get(documentId);
    if (!document) {
      // Traces name a document by position, never by its title.
      const snapshot = await tracer.span(`read document ${read.size + 1}`, () =>
        pullDocument({
          containerId,
          deadline,
          documentId,
          includeBlobs: false,
          localId: row.id,
          session,
        }),
      );
      document = {
        fields: snapshot.structuredFields,
        kind: snapshot.documentKind,
        rows: snapshot.rows.map((documentRow) => documentRow.fields),
      };
      read.set(documentId, document);
    }
    byFolder.set(containerId, [...(byFolder.get(containerId) ?? []), document]);
  }
  session.assertNoFailures();
  return byFolder;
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
  documents: ReadonlyMap<string, readonly SecretDocument[]>,
): ExportedTree {
  const [top] = subtree;
  if (!top) throw new Error("The export has no folder.");
  const tallies: Pick<ExportedTree, "counts" | "problems"> = {
    counts: { envFiles: 0, folders: 0, notFiles: 0, passcodes: 0 },
    problems: [],
  };
  const build = (node: ContainerNode, path: string) => {
    tallies.counts.folders += 1;
    const files = (documents.get(node.id) ?? []).flatMap((document) =>
      tally(secretFile(document), path, tallies),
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
      const subtree = folderSubtree(
        account.folders,
        exportFolder(input, account, options.folderName ?? target.name),
      );
      const documents = await readDocuments(
        session,
        subtree.map((node) => node.id),
      );
      return exportTree(subtree, documents);
    },
    {
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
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
