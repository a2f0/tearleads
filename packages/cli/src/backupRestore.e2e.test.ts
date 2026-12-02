import { afterEach, beforeAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeApiDatabase, routeApp } from "@tearleads/api/test-runtime";
import {
  BACKUP_FORMAT_VERSION,
  backupFileRequiresPassword,
  exportLocalBackupBytes,
  inspectBackupManifest,
} from "@tearleads/client-sdk";
import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "app/continuity";
import { openBackupFileSource } from "./backupFileIo";
import { runCli } from "./cli";
import { testContext } from "./cli.testUtils";
import { withOfflineStoreSession } from "./offlineSession";
import { registerCliTestAccount } from "./registerCliAccount.testUtils";
import { withSession } from "./session";
import { disabledTracer } from "./trace";

let apiBaseUrl = "";
const requests: string[] = [];
const created: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "tearleads-cli-backup-"));
  created.push(directory);
  return directory;
}

async function signedIn(options: { answer?: string; password?: string } = {}) {
  const account = await registerCliTestAccount(apiBaseUrl);
  const dataDir = temporaryDirectory();
  const cli = testContext({
    ...(options.answer === undefined ? {} : { answer: options.answer }),
    apiBaseUrl,
    dataDir,
    ...(options.password === undefined ? {} : { password: options.password }),
    recoveryKey: account.seedPhrase,
  });
  expect(await runCli(["login"], cli.context)).toBe(0);
  cli.output.stdout.length = 0;

  const run = async (...argv: string[]) => {
    cli.output.stdout.length = 0;
    cli.output.stderr.length = 0;
    const exitCode = await runCli(argv, cli.context);
    return {
      exitCode,
      stderr: [...cli.output.stderr],
      stdout: [...cli.output.stdout],
    };
  };

  return { account, context: cli.context, dataDir, run };
}

beforeAll(async () => {
  await initializeApiDatabase();
  const server = Bun.serve({
    fetch: (request) => {
      const { pathname } = new URL(request.url);
      requests.push(`${request.method} ${pathname}`);
      return routeApp.fetch(request);
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  apiBaseUrl = server.url.origin;
});

afterEach(() => {
  for (const directory of created.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("online backup syncs account to encrypted .tbu, inspects, restores to cleared store, and exports offline with zero API calls", async () => {
  const { run } = await signedIn({
    answer: "yes",
    password: "backup-secret-password",
  });

  // Seed a folder and document on the server from an ephemeral device.
  const secretsDir = join(temporaryDirectory(), "secrets");
  mkdirSync(secretsDir);
  writeFileSync(join(secretsDir, "app.env"), "API_TOKEN=secret-value\n");
  const seeded = await run(
    "restore-matrix-secrets",
    secretsDir,
    "--name",
    "Backup Target",
    "--ephemeral",
  );
  expect(seeded).toMatchObject({ exitCode: 0, stderr: [] });

  const outDir = temporaryDirectory();
  const archivePath = join(outDir, "account.tbu");

  // Online encrypted backup (default: syncs from API).
  const exported = await run("backup", archivePath);
  expect(exported.exitCode).toBe(0);
  expect(exported.stderr).toEqual([]);
  expect(exported.stdout[0]).toContain(`Backup saved to ${archivePath}`);
  expect(exported.stdout[0]).toContain("encrypted, synced account");
  expect(statSync(archivePath).mode & 0o777).toBe(0o600);

  const opened = await openBackupFileSource(archivePath);
  try {
    expect(await backupFileRequiresPassword(opened.source)).toBe(true);
  } finally {
    await opened.close();
  }

  // Existing output file is refused without --force, overwritten with --force.
  const collision = await run("backup", archivePath);
  expect(collision.exitCode).toBe(1);
  expect(collision.stderr[0]).toContain("already exists");
  const overwritten = await run("backup", archivePath, "--force");
  expect(overwritten.exitCode).toBe(0);
  expect(overwritten.stderr).toEqual([]);

  // Inspect without touching API or local storage.
  const requestsBeforeInspect = requests.length;
  const inspected = await run("restore", archivePath, "--inspect");
  expect(inspected.exitCode).toBe(0);
  expect(requests.length).toBe(requestsBeforeInspect);
  expect(inspected.stdout.join("\n")).toContain(
    `format        .tbu v${BACKUP_FORMAT_VERSION}`,
  );
  expect(inspected.stdout.join("\n")).toContain("AES-256-GCM");

  // Clear local storage completely, then restore from the .tbu archive offline.
  expect((await run("storage", "clear")).exitCode).toBe(0);
  const requestsBeforeRestore = requests.length;
  const restored = await run("restore", archivePath, "--force");
  expect(restored.exitCode).toBe(0);
  expect(restored.stderr).toEqual([]);
  expect(requests.length).toBe(requestsBeforeRestore);
  expect(restored.stdout[0]).toContain(`Restored backup ${archivePath}`);

  // Export again with --offline and --no-password: zero API calls, preserves tables/rows.
  const offlinePath = join(outDir, "offline.tbu");
  const offlineExport = await run(
    "backup",
    offlinePath,
    "--offline",
    "--no-password",
  );
  expect(offlineExport.exitCode).toBe(0);
  expect(requests.length).toBe(requestsBeforeRestore);
  expect(offlineExport.stderr.join("\n")).toContain("not encrypted");
  expect(offlineExport.stdout[0]).toContain(
    "unencrypted, local store (offline)",
  );
  expect(offlineExport.stdout[1]).toBe(restored.stdout[1]);

  // Interactive restore prompt works when terminal confirms with yes.
  const interactiveRestore = await run("restore", offlinePath);
  expect(interactiveRestore.exitCode).toBe(0);
  expect(interactiveRestore.stderr.join("\n")).toContain("not encrypted");
}, 60_000);

test("backup supports --ephemeral with --key-stdin --api-url and --no-password, leaving no local data", async () => {
  const account = await registerCliTestAccount(apiBaseUrl);
  const dataDir = temporaryDirectory();
  const outDir = temporaryDirectory();
  const archivePath = join(outDir, "ephemeral.tbu");

  const cli = testContext({
    dataDir,
    recoveryKey: account.seedPhrase,
    stdinIsTerminal: false,
  });
  const exitCode = await runCli(
    [
      "backup",
      archivePath,
      "--ephemeral",
      "--key-stdin",
      "--api-url",
      apiBaseUrl,
      "--no-password",
      "--no-blobs",
    ],
    cli.context,
  );
  expect(exitCode).toBe(0);
  expect(existsSync(archivePath)).toBe(true);
  // --key-stdin / --api-url leaves no persistent store behind.
  expect(existsSync(join(dataDir, "production"))).toBe(false);
}, 60_000);

test("restore refuses wrong password, legacy JSON backups, and non-TTY overwrite without --force", async () => {
  const { account, dataDir } = await signedIn({ password: "right-password" });
  const outDir = temporaryDirectory();
  const archivePath = join(outDir, "encrypted.tbu");

  // Export encrypted archive with right-password.
  const exporter = testContext({
    apiBaseUrl,
    dataDir,
    password: "right-password",
    recoveryKey: account.seedPhrase,
  });
  expect(await runCli(["login"], exporter.context)).toBe(0);
  expect(await runCli(["backup", archivePath], exporter.context)).toBe(0);

  // Wrong password on --inspect fails cleanly.
  const wrongInspector = testContext({
    apiBaseUrl,
    dataDir,
    password: "wrong-password",
  });
  expect(
    await runCli(["restore", archivePath, "--inspect"], wrongInspector.context),
  ).toBe(1);
  expect(wrongInspector.output.stderr[0]).toContain(
    "Backup password is incorrect",
  );

  // Legacy JSON backup is strictly refused.
  const legacyPath = join(outDir, "old.tlbackup.json");
  writeFileSync(
    legacyPath,
    JSON.stringify({ format: "tearleads.local-backup.payload", version: 18 }),
  );
  const legacyCheck = testContext({ apiBaseUrl, dataDir });
  expect(
    await runCli(["restore", legacyPath, "--inspect"], legacyCheck.context),
  ).toBe(1);
  expect(legacyCheck.output.stderr[0]).toContain(
    "Backup file format is not supported.",
  );

  // Wrong password on real restore fails cleanly before modifying local storage.
  const beforeWrongRestorePath = join(outDir, "before-wrong.tbu");
  const afterWrongRestorePath = join(outDir, "after-wrong.tbu");
  const snapshotBefore = testContext({
    apiBaseUrl,
    dataDir,
    recoveryKey: account.seedPhrase,
  });
  expect(await runCli(["login"], snapshotBefore.context)).toBe(0);
  snapshotBefore.output.stdout.length = 0;
  expect(
    await runCli(
      ["backup", beforeWrongRestorePath, "--offline", "--no-password"],
      snapshotBefore.context,
    ),
  ).toBe(0);

  const wrongRestorer = testContext({
    apiBaseUrl,
    dataDir,
    password: "wrong-password",
    recoveryKey: account.seedPhrase,
  });
  expect(await runCli(["login"], wrongRestorer.context)).toBe(0);
  wrongRestorer.output.stderr.length = 0;
  expect(
    await runCli(["restore", archivePath, "--force"], wrongRestorer.context),
  ).toBe(1);
  expect(wrongRestorer.output.stderr[0]).toContain(
    "Backup password is incorrect",
  );

  const snapshotAfter = testContext({
    apiBaseUrl,
    dataDir,
    recoveryKey: account.seedPhrase,
  });
  expect(await runCli(["login"], snapshotAfter.context)).toBe(0);
  snapshotAfter.output.stdout.length = 0;
  expect(
    await runCli(
      ["backup", afterWrongRestorePath, "--offline", "--no-password"],
      snapshotAfter.context,
    ),
  ).toBe(0);
  expect(snapshotAfter.output.stdout[1]).toBe(snapshotBefore.output.stdout[1]);

  // Foreign-identity backup is refused without --force and warns when forced.
  const foreignAccount = await registerCliTestAccount(apiBaseUrl);
  const foreignDataDir = temporaryDirectory();
  const foreignCli = testContext({
    answer: "yes",
    apiBaseUrl,
    dataDir: foreignDataDir,
    password: "right-password",
    recoveryKey: foreignAccount.seedPhrase,
  });
  expect(await runCli(["login"], foreignCli.context)).toBe(0);
  foreignCli.output.stderr.length = 0;
  expect(await runCli(["restore", archivePath], foreignCli.context)).toBe(1);
  expect(foreignCli.output.stderr[0]).toContain("Backup belongs to identity");
  expect(foreignCli.output.stderr[0]).toContain("Pass --force");

  foreignCli.output.stderr.length = 0;
  expect(
    await runCli(["restore", archivePath, "--force"], foreignCli.context),
  ).toBe(0);
  expect(foreignCli.output.stderr.join("\n")).toContain(
    "Warning: restoring backup from identity",
  );

  // Crafted signingFingerprint containing terminal escape bytes is escaped in
  // the --force identity-mismatch warning on stderr.
  const crafted = await withOfflineStoreSession(
    {
      apiBaseUrl,
      recoveryKey: foreignAccount.seedPhrase,
      store: {
        dataDir: foreignDataDir,
        target: "production",
      },
      tracer: disabledTracer,
    },
    (offline) =>
      exportLocalBackupBytes({
        blobStore: offline.blobStore,
        databaseId: offline.databaseId,
        execSql: offline.execSql,
        includeBlobs: false,
        signingFingerprint: "\u001b]0;pwn\u0007abcd",
      }),
  );
  const craftedPath = join(outDir, "crafted-fingerprint.tbu");
  writeFileSync(craftedPath, crafted.bytes);
  foreignCli.output.stderr.length = 0;
  expect(
    await runCli(["restore", craftedPath, "--force"], foreignCli.context),
  ).toBe(0);
  const warningText = foreignCli.output.stderr.join("\n");
  expect(warningText).toContain("Warning: restoring backup from identity");
  expect(warningText).not.toContain("\u001b");
  expect(warningText).not.toContain("\u0007");
  expect(warningText).toContain("\\u{001b}]0;pwn\\u{0007}");

  // Non-TTY restore without --force refuses before modifying local storage.
  const nonTty = testContext({
    apiBaseUrl,
    dataDir,
    password: "right-password",
    recoveryKey: account.seedPhrase,
    stdinIsTerminal: false,
  });
  expect(await runCli(["login"], nonTty.context)).toBe(0);
  nonTty.output.stderr.length = 0;
  expect(await runCli(["restore", archivePath], nonTty.context)).toBe(1);
  expect(nonTty.output.stderr[0]).toContain("Pass --force to confirm");
}, 60_000);

test("online backup hydrates remote attachments by default and omits them with --no-blobs", async () => {
  const { account, run } = await signedIn({ password: "blob-password" });
  const attachmentBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 1, 2, 3, 4]);

  // Upload a note with an attachment from a separate ephemeral device.
  await withSession(
    {
      apiBaseUrl,
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      recoveryKey: account.seedPhrase,
    },
    async (session) => {
      const store = session.sdk.documents.open({
        containerId: account.rootContainerId,
        localId: crypto.randomUUID(),
      });
      expect(await store.ensureInitialized()).toBe(true);
      await store.setText("Note with attachment");
      await store.attachFiles([
        {
          bytes: attachmentBytes,
          mimeType: "application/octet-stream",
          name: "sample.bin",
        },
      ]);
      expect(await store.requestRemoteSyncAndWait(session.signal)).toBe(true);
      expect(store.getSnapshot().attachments).toHaveLength(1);
    },
  );

  const outDir = temporaryDirectory();

  // --no-blobs with --ephemeral skips downloading attachment bytes.
  const noBlobsPath = join(outDir, "no-blobs.tbu");
  const downloadsBeforeNoBlobs = requests.filter((r) =>
    r.includes("/download"),
  ).length;
  const noBlobsResult = await run(
    "backup",
    noBlobsPath,
    "--no-blobs",
    "--no-password",
    "--ephemeral",
  );
  expect(noBlobsResult.exitCode).toBe(0);
  const downloadsAfterNoBlobs = requests.filter((r) =>
    r.includes("/download"),
  ).length;
  expect(downloadsAfterNoBlobs).toBe(downloadsBeforeNoBlobs);
  const noBlobsSource = await openBackupFileSource(noBlobsPath);
  try {
    const { manifest } = await inspectBackupManifest({
      source: noBlobsSource.source,
    });
    expect(manifest.summary.blobCount).toBe(0);
    expect(manifest.summary.blobBytes).toBe(0);
  } finally {
    await noBlobsSource.close();
  }

  // Default online backup downloads the attachment and includes its bytes.
  const fullPath = join(outDir, "with-blobs.tbu");
  const fullResult = await run("backup", fullPath);
  expect(fullResult.exitCode).toBe(0);
  const fullSource = await openBackupFileSource(fullPath);
  try {
    const { manifest } = await inspectBackupManifest({
      password: "blob-password",
      source: fullSource.source,
    });
    expect(manifest.summary.blobCount).toBe(1);
    expect(manifest.summary.blobBytes).toBe(attachmentBytes.byteLength);
    expect(manifest.summary.missingBlobCount).toBe(0);
  } finally {
    await fullSource.close();
  }

  // Clear local storage, restore offline, and confirm offline export keeps the blob.
  expect((await run("storage", "clear")).exitCode).toBe(0);
  expect((await run("restore", fullPath, "--force")).exitCode).toBe(0);
  const offlinePath = join(outDir, "offline-with-blobs.tbu");
  expect(
    (await run("backup", offlinePath, "--offline", "--no-password")).exitCode,
  ).toBe(0);
  const offlineSource = await openBackupFileSource(offlinePath);
  try {
    const { manifest } = await inspectBackupManifest({
      source: offlineSource.source,
    });
    expect(manifest.summary.blobCount).toBe(1);
    expect(manifest.summary.blobBytes).toBe(attachmentBytes.byteLength);
    expect(manifest.summary.missingBlobCount).toBe(0);
  } finally {
    await offlineSource.close();
  }
}, 60_000);
