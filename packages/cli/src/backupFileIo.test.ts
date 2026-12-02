import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BackupRestoreConflictError,
  DocumentPurgeCheckpointConflictError,
  type OrganizationMembership,
} from "@tearleads/client-sdk";
import {
  formatBackupByteCount,
  openBackupFileSource,
  resolveBackupOutputPath,
  writeBackupToFile,
} from "./backupFileIo";
import { runCli } from "./cli";
import { saveTestIdentity, testContext } from "./cli.testUtils";
import { formatConflictError } from "./commands/restore";
import { selectTargetOrganizations } from "./syncAccountForBackup";

const created: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tearleads-backup-io-"));
  created.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of created.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

describe("backupFileIo", () => {
  test("refuses symlinks, non-regular files, missing files, and out-of-range reads", async () => {
    const dir = tempDir();
    const realFile = join(dir, "real.tbu");
    const linkFile = join(dir, "link.tbu");
    const subDir = join(dir, "subdir");
    writeFileSync(realFile, new Uint8Array([1, 2, 3, 4]));
    symlinkSync(realFile, linkFile);
    mkdirSync(subDir);

    await expect(
      openBackupFileSource(join(dir, "missing.tbu")),
    ).rejects.toThrow("No backup file at");
    await expect(openBackupFileSource(linkFile)).rejects.toThrow(
      "must not be a symlink",
    );
    await expect(openBackupFileSource(subDir)).rejects.toThrow(
      "is not a regular file",
    );

    const opened = await openBackupFileSource(realFile);
    try {
      expect(await opened.source.read(0, 0)).toEqual(new Uint8Array(0));
      expect(await opened.source.read(1, 2)).toEqual(new Uint8Array([2, 3]));
      await expect(opened.source.read(-1, 1)).rejects.toThrow("out of bounds");
      await expect(opened.source.read(3, 2)).rejects.toThrow("out of bounds");
    } finally {
      await opened.close();
    }
  });

  test("resolves directory targets, rejects missing parents, and enforces --force", async () => {
    const dir = tempDir();
    const resolvedInDir = await resolveBackupOutputPath({
      defaultFileName: "auto.tbu",
      force: false,
      outputPath: dir,
    });
    expect(resolvedInDir).toBe(join(dir, "auto.tbu"));

    writeFileSync(resolvedInDir, "existing");
    await expect(
      resolveBackupOutputPath({
        defaultFileName: "auto.tbu",
        force: false,
        outputPath: dir,
      }),
    ).rejects.toThrow("already exists");

    expect(
      await resolveBackupOutputPath({
        defaultFileName: "auto.tbu",
        force: true,
        outputPath: dir,
      }),
    ).toBe(resolvedInDir);

    await expect(
      resolveBackupOutputPath({
        defaultFileName: "auto.tbu",
        force: false,
        outputPath: join(dir, "no-such-dir", "out.tbu"),
      }),
    ).rejects.toThrow("Backup output directory does not exist");
  });

  test("removes temp files on error and blocks concurrent overwrite races without --force", async () => {
    const dir = tempDir();
    const outPath = join(dir, "archive.tbu");

    await expect(
      writeBackupToFile(outPath, { force: false }, async (sink) => {
        await sink.write(new Uint8Array([1, 2, 3]));
        throw new Error("boom during export");
      }),
    ).rejects.toThrow("boom during export");
    expect(readdirSync(dir)).toEqual([]);

    // Simulate a file appearing at outPath while export is streaming.
    await expect(
      writeBackupToFile(outPath, { force: false }, async (sink) => {
        await sink.write(new Uint8Array([9, 8, 7]));
        writeFileSync(outPath, "pre-existing");
      }),
    ).rejects.toThrow("already exists");
    expect(readFileSync(outPath, "utf8")).toBe("pre-existing");
    expect(readdirSync(dir)).toEqual(["archive.tbu"]);

    // With force: true, atomically replaces the existing file and leaves no temp file.
    await writeBackupToFile(outPath, { force: true }, async (sink) => {
      await sink.write(new Uint8Array([4, 5, 6]));
    });
    expect(new Uint8Array(readFileSync(outPath))).toEqual(
      new Uint8Array([4, 5, 6]),
    );
    expect(readdirSync(dir)).toEqual(["archive.tbu"]);
  });

  test("formats byte sizes cleanly", () => {
    expect(formatBackupByteCount(512)).toBe("512 B");
    expect(formatBackupByteCount(2048)).toBe("2.0 KiB");
    expect(formatBackupByteCount(5 * 1024 * 1024)).toBe("5.0 MiB");
    expect(formatBackupByteCount(2 * 1024 * 1024 * 1024)).toBe("2.00 GiB");
  });
});

describe("backup/restore policy guards", () => {
  const memberships: OrganizationMembership[] = [
    {
      isPersonalOrganizationOwner: true,
      leaveRequestedAt: null,
      organizationId: "org-personal",
      syncPaused: true,
    },
    {
      isPersonalOrganizationOwner: false,
      leaveRequestedAt: null,
      organizationId: "org-shared-active",
      syncPaused: false,
    },
    {
      isPersonalOrganizationOwner: false,
      leaveRequestedAt: null,
      organizationId: "org-shared-paused",
      syncPaused: true,
    },
  ];

  test("selectTargetOrganizations skips paused shared orgs, keeps personal org, and rejects unknown or paused --org", () => {
    expect(
      selectTargetOrganizations(memberships, undefined).map(
        (m) => m.organizationId,
      ),
    ).toEqual(["org-personal", "org-shared-active"]);

    expect(
      selectTargetOrganizations(memberships, "org-shared-active").map(
        (m) => m.organizationId,
      ),
    ).toEqual(["org-shared-active"]);

    expect(() => selectTargetOrganizations(memberships, "org-missing")).toThrow(
      "You are not a member of organization org-missing.",
    );

    expect(() =>
      selectTargetOrganizations(memberships, "org-shared-paused"),
    ).toThrow("Sync of organization org-shared-paused is paused");
  });

  test("formatConflictError reports recording status and rollback failures", () => {
    const row = {
      document_id: "doc-1",
      document_manifest_hash: "a".repeat(64),
      organization_id: "org-1",
      purge_event_hash: "b".repeat(64),
      updated_at: "2026-12-02T00:00:00.000Z",
    };
    const conflict = new DocumentPurgeCheckpointConflictError(row, {
      ...row,
      purge_event_hash: "c".repeat(64),
    });

    const recorded = formatConflictError(
      new BackupRestoreConflictError({
        cause: conflict,
        conflict,
        ledgerFailures: [],
        recording: "recorded",
        rollbackFailures: [],
      }),
    );
    expect(recorded.message).toContain("recorded as a security incident");

    const buffered = formatConflictError(
      new BackupRestoreConflictError({
        cause: conflict,
        conflict,
        ledgerFailures: [],
        recording: "buffered",
        rollbackFailures: [],
      }),
    );
    expect(buffered.message).toContain("buffered for security-incident");

    const failedWithRollback = formatConflictError(
      new BackupRestoreConflictError({
        cause: conflict,
        conflict,
        ledgerFailures: [new Error("db full")],
        recording: "failed",
        rollbackFailures: [new Error("blob missing")],
      }),
    );
    expect(failedWithRollback.message).toContain(
      "could not be recorded as a security incident",
    );
    expect(failedWithRollback.message).toContain(
      "1 restored attachment blob(s) could not be rolled back",
    );
  });

  test("backup --offline refuses when no local data directory is configured", async () => {
    const dir = tempDir();
    const { context, keyStore, output } = testContext({
      password: "secret",
    });
    await saveTestIdentity(keyStore, "production", "abandon ability able");
    const exitCode = await runCli(
      ["backup", join(dir, "offline.tbu"), "--offline", "--no-password"],
      context,
    );
    expect(exitCode).toBe(1);
    expect(output.stderr[0]).toContain(
      "backup --offline requires a local data directory",
    );
  });
});
