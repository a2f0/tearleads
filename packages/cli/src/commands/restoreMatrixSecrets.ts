import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/continuity";
import { resolveSeedAccount } from "@tearleads/app-domain/seed";
import {
  MATRIX_SECRETS_MAX_FILE_BYTES,
  type MatrixSecretsFolder,
  type MatrixSecretsTree,
  readMatrixSecrets,
} from "@tearleads/matrix-secrets";
import type { CommandInput, MatrixSecretsRestoreOptions } from "../cliContext";
import { uniqueFolderName } from "../folderTree";
import {
  envLinesLeftOut,
  secretDocument,
} from "../matrix-secrets/secretDocuments";
import { plural } from "../plural";
import { printable } from "../printable";
import { createRestoredDocuments } from "../restoreDocuments";
import { createRestoreFolders, partialRestoreError } from "../restoreFolders";
import { apiLabel, requireCredential, withCredential } from "./account";

// The root of `/` has no name, and a directory's can be all spaces.
const DEFAULT_FOLDER_NAME = "matrix-secrets";
const UNNAMED_FOLDER = "Untitled folder";

interface TreeCounts {
  commentLines: number;
  envFiles: number;
  folders: number;
  otherLines: number;
  passcodes: number;
}

function countFolder(
  folder: MatrixSecretsFolder,
  counts: TreeCounts,
): TreeCounts {
  counts.folders += 1;
  for (const file of folder.files) {
    if (file.kind !== "env") {
      counts.passcodes += 1;
      continue;
    }
    const leftOut = envLinesLeftOut(file.text);
    counts.envFiles += 1;
    counts.commentLines += leftOut.comments;
    counts.otherLines += leftOut.other;
  }
  for (const child of folder.folders) countFolder(child, counts);
  return counts;
}

function reportRestore(
  input: CommandInput,
  tree: MatrixSecretsTree,
  result: { folderId: string; folderName: string },
) {
  const counts = countFolder(tree.root, {
    commentLines: 0,
    envFiles: 0,
    folders: 0,
    otherLines: 0,
    passcodes: 0,
  });
  input.context.stdout(
    printable(
      `Restored ${plural(counts.envFiles, ".env file")} and ${plural(counts.passcodes, "passcode")} in ${plural(counts.folders, "folder")} to "${result.folderName}" (${result.folderId}) on ${apiLabel(input)}.`,
    ),
  );
  const { hidden, links, special, tooLarge } = tree.skipped;
  const leftOut = [
    counts.commentLines
      ? `${plural(counts.commentLines, "comment line")} in .env files`
      : null,
    counts.otherLines
      ? `${plural(counts.otherLines, "line")} in .env files that are not NAME=value`
      : null,
    hidden ? plural(hidden, "hidden entry", "hidden entries") : null,
    links ? `${plural(links, "symbolic link")} (not followed)` : null,
    special
      ? plural(special, "socket, pipe, or device", "sockets, pipes, or devices")
      : null,
    tooLarge
      ? `${plural(tooLarge, "file")} over ${MATRIX_SECRETS_MAX_FILE_BYTES / 1024 / 1024} MiB`
      : null,
  ].filter((part) => part !== null);
  if (leftOut.length > 0) {
    input.context.stdout(`Left out: ${leftOut.join(", ")}.`);
  }
}

function requireRestoreOptions(
  input: CommandInput,
): MatrixSecretsRestoreOptions {
  if (!input.matrixSecrets) {
    throw new Error("restore-matrix-secrets needs a matrix-secrets folder.");
  }
  return input.matrixSecrets;
}

/**
 * Reads a matrix-secrets folder, then restores it into a new folder under
 * the signed-in account's root: one folder per directory, one `.env`
 * document per `.env` file, and one passcode per other file. Every run makes
 * a new folder.
 */
export async function restoreMatrixSecrets(input: CommandInput): Promise<void> {
  const options = requireRestoreOptions(input);
  const { tracer } = input;
  const credential = await requireCredential(input);
  // Read before signing in, so a wrong path costs no session.
  const tree = await tracer.span("read matrix-secrets", () =>
    readMatrixSecrets(options.directory),
  );
  const result = await withCredential(
    input,
    credential,
    async (session) => {
      const { folders, rootId, signingPrivateKey } = await resolveSeedAccount(
        session,
        input.organizationId,
        "restore-matrix-secrets",
      );
      const folderName = uniqueFolderName(
        [options.folderName, tree.root.name]
          .map((name) => name?.trim() ?? "")
          .find((name) => name.length > 0) ?? DEFAULT_FOLDER_NAME,
        new Set(
          folders
            .filter((node) => node.parentId === rootId)
            .map((node) => node.name),
        ),
      );
      try {
        const restored = await createRestoreFolders(session, {
          childName: (folder) => folder.name.trim() || UNNAMED_FOLDER,
          children: (folder) => folder.folders,
          folderName,
          root: tree.root,
          rootId,
        });
        const restoreFolderId = restored[0]?.folderId;
        if (!restoreFolderId) throw new Error("The restore has no folder.");
        await createRestoredDocuments(session, {
          documents: restored.flatMap(({ folderId, source }) =>
            source.files.map((file) => secretDocument(folderId, file)),
          ),
          noun: "file",
          restoreFolderId,
          scope: "tearleads.matrix-secrets",
          signingPrivateKey,
        });
        return { folderId: restoreFolderId, folderName };
      } catch (error) {
        // The folder may already hold part of the restore; say which one.
        throw partialRestoreError(error, folderName);
      }
    },
    {
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      automaticSessionRenewal: false,
    },
  );
  reportRestore(input, tree, result);
}
