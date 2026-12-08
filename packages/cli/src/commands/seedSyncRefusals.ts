import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/continuity";
import {
  deriveSeedUuid,
  resolveSeedAccount,
  type SeedSyncRefusalsLocalInput,
  SYNC_REFUSALS_NAMESPACE,
  seedSyncRefusalsLocalState,
  seedSyncRefusalsRemote,
} from "@tearleads/app-domain/seed";
import type { BackupSummary } from "@tearleads/client-sdk";
import {
  assertBackupPasswordStdinCompatible,
  resolveBackupPassword,
  runBackupExport,
} from "../backupArchiveExport";
import {
  formatBackupSummaryLine,
  resolveBackupOutputPath,
} from "../backupFileIo";
import type { CommandInput, SeedSyncRefusalsOptions } from "../cliContext";
import { legalTermsAgreement } from "../legalTerms";
import { printable } from "../printable";
import { cliSeedAccounts } from "../seedAccounts";
import type { CliSession } from "../session";
import { syncAccountForBackup } from "../syncAccountForBackup";
import { apiBaseUrl, requireCredential, withCredential } from "./account";

function defaultRefusalsBackupFileName(createdAt: string): string {
  const stamp = createdAt.replace(/\.\d{3}Z$/u, "Z").replaceAll(":", "-");
  return `tearleads-sync-refusals-${stamp}.tbu`;
}

async function resolveLocalSeedTarget(
  session: CliSession,
  input: CommandInput,
  remote: Awaited<ReturnType<typeof seedSyncRefusalsRemote>> | null,
): Promise<SeedSyncRefusalsLocalInput & { readonly placedInRoot: boolean }> {
  if (remote) {
    return {
      organizationId: remote.organizationId,
      placedInRoot: false,
      rootId: remote.rootId,
      signingPrivateKey: remote.signingPrivateKey,
      targetFolderId: remote.syncRefusalsFolderId,
    };
  }
  const resolved = await resolveSeedAccount(
    session,
    input.organizationId,
    "seed-sync-refusals",
  );
  const expectedFolderId = deriveSeedUuid(
    resolved.signingPrivateKey,
    SYNC_REFUSALS_NAMESPACE,
    `${resolved.rootId}/folder/sync-refusals`,
  );
  const existingFolder = resolved.folders.find(
    (folder) => folder.id === expectedFolderId,
  );
  return {
    organizationId: resolved.organizationId,
    placedInRoot: existingFolder === undefined,
    rootId: resolved.rootId,
    signingPrivateKey: resolved.signingPrivateKey,
    targetFolderId: existingFolder?.id ?? resolved.rootId,
  };
}

function reportSeedSyncRefusals(
  input: CommandInput,
  result: {
    readonly encrypted: boolean;
    readonly fixtureCount: number;
    readonly outputPath: string;
    readonly placedInRoot: boolean;
    readonly seededRemote: boolean;
    readonly summary: BackupSummary;
  },
): void {
  const mode = result.encrypted ? "encrypted" : "unencrypted";
  if (!result.encrypted) {
    input.context.stderr(
      "Warning: this sync-refusals archive is not encrypted (--no-password).",
    );
  }
  const skippedMessage = result.placedInRoot
    ? "Skipped remote refusal fixtures (--skip-remote); no Sync Refusals folder existed, so local fixtures were placed under your personal root."
    : "Skipped remote refusal fixtures (--skip-remote); synced existing account state before seeding local refusals.";
  input.context.stdout(
    result.seededRemote
      ? "Seeded remote refusal fixtures: Sync Refusals folder + guide, Trash note + folder, and Read-Only Shared Refusals."
      : skippedMessage,
  );
  input.context.stdout(
    printable(
      `Seeded ${result.fixtureCount} local refusal/recovery fixtures and saved .tbu archive to ${result.outputPath} (${mode}).`,
    ),
  );
  input.context.stdout(formatBackupSummaryLine(result.summary));
  input.context.stdout(
    "Restore this archive in Identity Manager -> Local Data -> Restore Backup to inspect Explorer, Outgoing, Recovery, Document Info, Sync Status, and System Monitor.",
  );
  input.context.stdout(
    "Note: local_sync_notices is device-local and omitted from .tbu backups; move a deeply nested folder past the depth limit while online to trigger a live notice.",
  );
}

export async function seedSyncRefusals(input: CommandInput): Promise<void> {
  const options: SeedSyncRefusalsOptions = input.seedSyncRefusals ?? {
    force: false,
    noPassword: false,
    skipRemote: false,
  };
  assertBackupPasswordStdinCompatible(
    "seed-sync-refusals",
    input,
    options.noPassword,
  );

  const credential = await requireCredential(input);
  const createdAt = new Date().toISOString();
  const outputPath = await resolveBackupOutputPath({
    defaultFileName: defaultRefusalsBackupFileName(createdAt),
    force: options.force,
    outputPath: options.outputPath,
  });
  const password = await resolveBackupPassword(input, options);

  const result = await withCredential(
    input,
    credential,
    async (session) => {
      const remote = options.skipRemote
        ? null
        : await session.tracer.span("seed remote sync refusals", () =>
            seedSyncRefusalsRemote(session, {
              accounts: cliSeedAccounts({
                agreeToLegalTerms: legalTermsAgreement(input),
                apiBaseUrl: apiBaseUrl(input),
                tracer: session.tracer,
              }),
              organizationId: input.organizationId,
            }),
          );
      const personalAccount = await resolveLocalSeedTarget(
        session,
        input,
        remote,
      );
      await syncAccountForBackup({
        includeBlobs: false,
        organizationId: input.organizationId,
        session,
      });
      // Restore the personal organization as active before offline seeding so
      // local container creates bind to the personal root rather than any
      // shared collaborator organization synced above.
      session.sdk.session.setOrganizationId(personalAccount.organizationId);
      session.sdk.session.setSyncEnabled(false);
      const local = await session.tracer.span("seed local sync refusals", () =>
        seedSyncRefusalsLocalState(session, personalAccount),
      );
      const exported = await runBackupExport({
        command: input,
        createdAt,
        force: options.force,
        includeBlobs: false,
        outputPath,
        password,
        runtime: {
          blobStore: session.sdk.blobs.store,
          databaseId: session.sdk.database.id,
          execSql: session.sdk.database.requireExecSql("seed-sync-refusals"),
          signingFingerprint: session.sdk.identity.signingFingerprint,
        },
      });
      return {
        exported,
        local,
        placedInRoot: personalAccount.placedInRoot,
        remote,
      };
    },
    {
      automaticSessionRenewal: false,
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      ephemeral: true,
    },
  );

  reportSeedSyncRefusals(input, {
    encrypted: password !== undefined,
    fixtureCount: result.local.fixtureCount,
    outputPath,
    placedInRoot: result.placedInRoot,
    seededRemote: result.remote !== null,
    summary: result.exported.summary,
  });
}
