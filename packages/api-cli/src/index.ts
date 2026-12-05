import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { embeddedMigrationPath } from "./migrationAssets";

const apiDatabaseEnvKey = "API_DATABASE";

function usage(): string {
  return [
    "Usage: tearleads-api-cli <command>",
    "",
    "Commands:",
    "  blob-store:list-keys [--prefix <prefix>] [--with-size]    List configured S3 blob store keys",
    "  designate-operator-org <organization-id> [--replace]    Make this organization the operator organization, whose administrators hold root",
    "  migrate    Apply pending API database migrations",
  ].join("\n");
}

function isHelpArg(arg: string | undefined): boolean {
  return arg === "-h" || arg === "--help";
}

function embeddedFileName(file: Blob): string | undefined {
  if (!("name" in file)) {
    return undefined;
  }

  return typeof file.name === "string" ? file.name : undefined;
}

async function materializeEmbeddedMigrations(): Promise<string | undefined> {
  const migrationFiles = Bun.embeddedFiles
    .map((file) => {
      const name = embeddedFileName(file);
      return {
        file,
        path: name ? embeddedMigrationPath(name) : undefined,
      };
    })
    .filter((entry) => entry.path !== undefined);

  if (migrationFiles.length === 0) {
    return undefined;
  }

  const migrationsFolder = await mkdtemp(
    join(tmpdir(), "tearleads-api-migrations-"),
  );

  try {
    for (const { file, path } of migrationFiles) {
      if (path === undefined) {
        continue;
      }

      const filePath = join(migrationsFolder, path);
      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(filePath, await file.text());
    }
  } catch (error) {
    await rm(migrationsFolder, { force: true, recursive: true });
    throw error;
  }

  return migrationsFolder;
}

async function cleanupApiDatabase(
  closeApiDatabase: () => Promise<void>,
  migrationsFolder: string | undefined,
): Promise<unknown> {
  let cleanupError: unknown;

  try {
    await closeApiDatabase();
  } catch (error) {
    cleanupError ??= error;
    console.error("Error closing API database:", error);
  }

  try {
    if (migrationsFolder) {
      await rm(migrationsFolder, { force: true, recursive: true });
    }
  } catch (error) {
    cleanupError ??= error;
    console.error("Error cleaning up API migration files:", error);
  }

  return cleanupError;
}

async function runMigrations(): Promise<void> {
  process.env[apiDatabaseEnvKey] ??= "postgres";

  const migrationsFolder = await materializeEmbeddedMigrations();
  const { closeApiDatabase, initializeApiDatabase } = await import(
    "@tearleads/api-shared/postgres"
  );

  try {
    console.log("Applying pending API database migrations...");
    await initializeApiDatabase(
      migrationsFolder ? { migrationsFolder } : undefined,
    );
    console.log("API database migrations are current.");
  } catch (error) {
    await cleanupApiDatabase(closeApiDatabase, migrationsFolder);
    throw error;
  }

  const cleanupError = await cleanupApiDatabase(
    closeApiDatabase,
    migrationsFolder,
  );
  if (cleanupError) {
    throw cleanupError;
  }
}

async function listBlobStoreKeys(args: readonly string[]): Promise<void> {
  const { listS3BlobStoreKeys, parseListBlobStoreKeysArgs } = await import(
    "./blobStoreKeys"
  );
  await listS3BlobStoreKeys(parseListBlobStoreKeysArgs(args));
}

async function designateOperatorOrganization(
  args: readonly string[],
): Promise<void> {
  // The schema module resolves the database dialect when it is imported, and
  // it throws under NODE_ENV=production without API_DATABASE, so the default
  // must be in place before anything that imports the schema loads.
  process.env[apiDatabaseEnvKey] ??= "postgres";
  const {
    designateOperatorOrganization: designate,
    formatDesignationOutcome,
    parseDesignateOperatorOrganizationArgs,
  } = await import("./operatorOrganization");
  const request = parseDesignateOperatorOrganizationArgs(args);

  const { closeApiDatabase, db } = await import(
    "@tearleads/api-shared/postgres"
  );

  try {
    console.log(formatDesignationOutcome(await designate(db, request)));
  } finally {
    await closeApiDatabase();
  }
}

// Operators run this by hand over SSH; a usage or lookup failure is an
// expected outcome, so report the message alone rather than a stack trace.
async function runDesignationCommand(args: readonly string[]): Promise<void> {
  try {
    await designateOperatorOrganization(args);
  } catch (error) {
    console.error(
      `Error: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

const command = process.argv[2];

if (isHelpArg(command)) {
  console.log(usage());
} else if (command === "blob-store:list-keys") {
  await listBlobStoreKeys(process.argv.slice(3));
} else if (command === "designate-operator-org") {
  await runDesignationCommand(process.argv.slice(3));
} else if (command === "migrate") {
  await runMigrations();
} else {
  if (command) {
    console.error(`Unknown command: ${command}`);
  } else {
    console.error(usage());
  }
  process.exit(1);
}
