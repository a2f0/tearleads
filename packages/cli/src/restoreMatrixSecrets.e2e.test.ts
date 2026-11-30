import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeApiDatabase, routeApp } from "@tearleads/api/test-runtime";
import { PASSCODE_ATTRIBUTE_VALUE_FIELD } from "app/passcode";
import { runCli } from "./cli";
import { saveTestIdentity, testContext } from "./cli.testUtils";
import { registerCliTestAccount } from "./registerCliAccount.testUtils";
import { readRestoredDocuments } from "./restoredDocuments.testUtils";
import { removeAllSavedIdentities } from "./savedIdentities";

const PRIVATE_KEY =
  "-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMG\n-----END PRIVATE KEY-----\n";
const KEYSTORE = new Uint8Array([0xfe, 0xed, 0xfe, 0xed, 0x00, 0x02, 0xff]);
const MODIFIED = new Date("2026-10-22T15:07:10.000Z");

/** A small matrix-secrets folder: two tiers, a root, and what is left out. */
async function writeSecretsFolder(base: string): Promise<string> {
  const secrets = join(base, "matrix-secrets");
  const prod = join(secrets, "tearleads", "prod");
  await mkdir(prod, { recursive: true });
  await mkdir(join(secrets, "tearleads", "staging"));
  await mkdir(join(secrets, "root"));
  await writeFile(join(secrets, "README.md"), "# Secrets\n");
  await writeFile(join(secrets, ".DS_Store"), new Uint8Array([0, 1]));
  await writeFile(
    join(secrets, "root", "root.env"),
    '# shared\nexport SHARED_TOKEN="s3cret Ω"\nEMPTY=\n',
  );
  await writeFile(
    join(prod, "app.env"),
    "API_KEY=abc123\n# rotated 2026-10-22\nDB_URL='postgres://u:p@h/db'\n",
  );
  await writeFile(join(prod, "AuthKey.p8"), PRIVATE_KEY);
  await writeFile(join(prod, "upload.keystore"), KEYSTORE);
  await utimes(join(prod, "AuthKey.p8"), MODIFIED, MODIFIED);
  await symlink(join(secrets, "tearleads"), join(secrets, "linked"));
  return secrets;
}

test("restore-matrix-secrets restores directories as folders, .env files and other files as documents", async () => {
  await initializeApiDatabase();
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      requests++;
      return routeApp.fetch(request);
    },
  });
  const base = await realpath(await mkdtemp(join(tmpdir(), "tearleads-mx-")));
  try {
    const apiBaseUrl = server.url.origin;
    const { rootContainerId, seedPhrase } =
      await registerCliTestAccount(apiBaseUrl);
    const secrets = await writeSecretsFolder(base);
    const { context, keyStore, output } = testContext({
      apiBaseUrl,
      recoveryKey: seedPhrase,
    });
    await saveTestIdentity(keyStore, "staging", seedPhrase);

    // A missing folder stops before any request.
    requests = 0;
    const missing = join(base, "missing");
    expect(
      await runCli(
        ["restore-matrix-secrets", missing, "--env", "staging"],
        context,
      ),
    ).toBe(1);
    expect(output.stderr).toEqual([`No matrix-secrets folder at ${missing}.`]);
    expect(requests).toBe(0);
    output.stderr.length = 0;

    // A second run never merges into the first; --name names the third,
    // which signs in with a one-time key instead of the saved one.
    for (const extra of [[], [], ["--name", " Secrets ", "--key-stdin"]]) {
      if (extra.includes("--key-stdin")) {
        await removeAllSavedIdentities(keyStore, "staging");
      }
      const argv = ["restore-matrix-secrets", secrets, "--env", "staging"];
      expect(await runCli([...argv, ...extra], context)).toBe(0);
    }
    expect(output.stderr).toEqual([]);
    expect(keyStore.items.size).toBe(0);
    const leftOut =
      "Left out: 2 comment lines in .env files, 1 hidden entry, 1 symbolic link (not followed).";
    // Each folder ID follows its quoted name.
    const reports = output.stdout.map((line) =>
      line.replace(/" \([^)]+\) on /u, '" (ID) on '),
    );
    expect(reports).toEqual(
      ["matrix-secrets", "matrix-secrets (2)", "Secrets"].flatMap((name) => [
        `Restored 2 .env files and 3 passcodes in 5 folders to "${name}" (ID) on staging.`,
        leftOut,
      ]),
    );

    const restored = await readRestoredDocuments(
      apiBaseUrl,
      seedPhrase,
      rootContainerId,
    );
    expect(restored.folders).toEqual(
      ["matrix-secrets", "matrix-secrets (2)", "Secrets"]
        .flatMap((name) => [
          name,
          `${name}/root`,
          `${name}/tearleads`,
          `${name}/tearleads/prod`,
          `${name}/tearleads/staging`,
        ])
        .sort(),
    );
    const inFirst = restored.documents.filter(
      ({ folder }) =>
        folder === "matrix-secrets" || folder.startsWith("matrix-secrets/"),
    );
    expect(
      inFirst.map(({ folder, kind, title }) => `${folder}: ${title} (${kind})`),
    ).toEqual([
      "matrix-secrets/tearleads/prod: AuthKey.p8 (passcode)",
      "matrix-secrets: README.md (passcode)",
      "matrix-secrets/tearleads/prod: app.env (env_file)",
      "matrix-secrets/root: root.env (env_file)",
      "matrix-secrets/tearleads/prod: upload.keystore (passcode)",
    ]);
    const byTitle = new Map(
      inFirst.map((document) => [document.title, document]),
    );
    expect(byTitle.get("app.env")?.fields).toMatchObject({
      fileName: "app.env",
    });
    expect(byTitle.get("app.env")?.rows).toEqual([
      expect.objectContaining({ key: "API_KEY", value: "abc123" }),
      expect.objectContaining({ key: "DB_URL", value: "postgres://u:p@h/db" }),
    ]);
    expect(byTitle.get("root.env")?.rows).toEqual([
      expect.objectContaining({ key: "SHARED_TOKEN", value: "s3cret Ω" }),
      expect.objectContaining({ key: "EMPTY", value: "" }),
    ]);
    expect(byTitle.get("AuthKey.p8")?.fields).toMatchObject({
      password: "",
      sourceId: "matrix-secrets:tearleads/prod/AuthKey.p8",
      sourceModifiedAt: MODIFIED.toISOString(),
      title: "AuthKey.p8",
    });
    expect(byTitle.get("AuthKey.p8")?.rows).toEqual([
      expect.objectContaining({
        name: "Contents",
        protected: "true",
        value: PRIVATE_KEY,
      }),
    ]);
    const keystore =
      byTitle.get("upload.keystore")?.rows[0]?.[PASSCODE_ATTRIBUTE_VALUE_FIELD];
    expect(keystore).toBeString();
    expect(new Uint8Array(Buffer.from(keystore ?? "", "base64"))).toEqual(
      KEYSTORE,
    );
    expect(byTitle.get("upload.keystore")?.rows).toEqual([
      expect.objectContaining({ name: "Contents (base64)", protected: "true" }),
    ]);
  } finally {
    await server.stop(true);
    await rm(base, { force: true, recursive: true });
  }
}, 120_000);
