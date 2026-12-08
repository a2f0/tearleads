import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeApiDatabase, routeApp } from "@tearleads/api/test-runtime";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/continuity";
import {
  type MatrixSecretsFolder,
  readMatrixSecrets,
} from "@tearleads/matrix-secrets";
import { runCli } from "./cli";
import {
  saveTestIdentity,
  serveCliTestApi,
  testContext,
} from "./cli.testUtils";
import { loadFolderTree } from "./folderTree";
import {
  KEYSTORE,
  PRIVATE_KEY,
  writeSecretsFolder,
} from "./matrixSecretsFolder.testUtils";
import { registerCliTestAccount } from "./registerCliAccount.testUtils";
import {
  createRestoredDocuments,
  type RestoreDocument,
} from "./restoreDocuments";
import { withSession } from "./session";

/** Adds a document, as another device would, to the folder at `path`. */
async function addDocument(
  apiBaseUrl: string,
  recoveryKey: string,
  path: readonly string[],
  document: Omit<RestoreDocument, "folderId">,
): Promise<void> {
  await withSession(
    {
      apiBaseUrl,
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      recoveryKey,
    },
    async (session) => {
      const { nodes } = await loadFolderTree(session);
      const rootId = session.sdk.runtime.input().auth.rootContainerId;
      if (!rootId) throw new Error("No root folder");
      let folderId = rootId;
      for (const name of path) {
        const parentId = folderId;
        const child = nodes.find(
          (node) => node.parentId === parentId && node.name === name,
        );
        if (!child) throw new Error(`No folder ${name}`);
        folderId = child.id;
      }
      const keys = session.sdk.identity.signingKeyPair;
      if (!keys) throw new Error("No signing key");
      await createRestoredDocuments(session, {
        documents: [{ ...document, folderId }],
        noun: "document",
        restoreFolderId: folderId,
        scope: "tearleads.export-test",
        signingPrivateKey: keys.signingPrivateKey,
      });
    },
  );
}

/** Every file of a folder read back, by path, and every folder's path. */
function flatten(folder: MatrixSecretsFolder) {
  const files: Record<string, string | Uint8Array> = {};
  const folders: string[] = [];
  const visit = (at: MatrixSecretsFolder) => {
    for (const file of at.files) {
      files[file.path] = file.kind === "binary" ? file.bytes : file.text;
    }
    for (const child of at.folders) {
      folders.push(child.path);
      visit(child);
    }
  };
  visit(folder);
  return { files, folders };
}

test("export-matrix-secrets writes a restored folder back out as files", async () => {
  await initializeApiDatabase();
  let requests = 0;
  const server = serveCliTestApi((request) => {
    requests++;
    return routeApp.fetch(request);
  });
  const base = await realpath(await mkdtemp(join(tmpdir(), "tearleads-mx-")));
  try {
    const apiBaseUrl = server.url.origin;
    const { seedPhrase } = await registerCliTestAccount(apiBaseUrl);
    const secrets = await writeSecretsFolder(join(base, "in"));
    // A saved store, so a later export starts from what an earlier one pulled.
    const { context, keyStore, output } = testContext({
      apiBaseUrl,
      dataDir: join(base, "data"),
    });
    await saveTestIdentity(keyStore, "staging", seedPhrase);
    const run = (...argv: string[]) => {
      output.stdout.length = 0;
      output.stderr.length = 0;
      return runCli([...argv, "--env", "staging"], context);
    };

    expect(await run("restore-matrix-secrets", secrets)).toBe(0);
    const folderId = /" \(([^)]+)\) on staging/u.exec(
      output.stdout[0] ?? "",
    )?.[1];
    expect(folderId).toBeString();
    // Another device's passcode, which holds no file.
    await addDocument(apiBaseUrl, seedPhrase, ["matrix-secrets"], {
      fields: { title: "GitHub", username: "octocat" },
      kind: "passcode",
      rows: [],
      sourceId: "github",
    });

    // The directory's name picks the folder the restore named after it.
    const out = join(base, "out", "matrix-secrets");
    expect(await run("export-matrix-secrets", out)).toBe(0);
    expect(output.stderr).toEqual([]);
    expect(output.stdout).toEqual([
      `Exported 2 .env files and 3 other files in 5 folders from "matrix-secrets" (${folderId}) on staging to ${out}.`,
      "Left out 1 document that is not a .env file or a passcode with Contents.",
    ]);
    const exported = await readMatrixSecrets(out);
    expect(exported.skipped).toEqual({
      hidden: 0,
      links: 0,
      special: 0,
      tooLarge: 0,
    });
    // Comments are gone; every value reads back the same.
    expect(flatten(exported.root)).toEqual({
      files: {
        "README.md": "# Secrets\n",
        "root/root.env": "SHARED_TOKEN='s3cret Ω'\nEMPTY=\n",
        "tearleads/prod/AuthKey.p8": PRIVATE_KEY,
        "tearleads/prod/app.env":
          "API_KEY=abc123\nDB_URL=postgres://u:p@h/db\n",
        "tearleads/prod/upload.keystore": KEYSTORE,
      },
      folders: ["root", "tearleads", "tearleads/prod", "tearleads/staging"],
    });

    // A second export from the saved store writes every file again, not only
    // the documents that changed since the first.
    const again = join(base, "again");
    expect(
      await run("export-matrix-secrets", again, "--name", "matrix-secrets"),
    ).toBe(0);
    expect(output.stdout[0]).toStartWith(
      "Exported 2 .env files and 3 other files in 5 folders",
    );
    expect(flatten((await readMatrixSecrets(again)).root)).toEqual(
      flatten(exported.root),
    );

    // A folder that holds anything is refused before any request.
    requests = 0;
    expect(await run("export-matrix-secrets", out)).toBe(1);
    expect(output.stderr).toEqual([
      `${out} is not empty; export into a new or empty folder, so nothing is overwritten.`,
    ]);
    expect(requests).toBe(0);

    const other = join(base, "other");
    expect(await run("export-matrix-secrets", other, "--name", "Missing")).toBe(
      1,
    );
    expect(output.stderr).toEqual([
      `No folder named "Missing" under your root on staging; pass --name with the folder's name or ID (tearleads ls lists them).`,
    ]);

    // A value no .env line can hold stops the export, picked by ID, whole.
    await addDocument(
      apiBaseUrl,
      seedPhrase,
      ["matrix-secrets", "tearleads", "prod"],
      {
        fields: { fileName: "bad.env" },
        kind: "env_file",
        rows: [{ key: "TWO", value: "first\nsecond" }],
        sourceId: "bad",
      },
    );
    expect(
      await run("export-matrix-secrets", other, "--name", folderId ?? ""),
    ).toBe(1);
    expect(output.stderr).toEqual([
      "Cannot write tearleads/prod/bad.env: the value of TWO spans lines or holds a NUL.",
      `Nothing was written to ${other}: fix 1 document in the app, then run the export again.`,
    ]);
    expect(existsSync(other)).toBe(false);
  } finally {
    await server.stop(true);
    await rm(base, { force: true, recursive: true });
  }
}, 120_000);
