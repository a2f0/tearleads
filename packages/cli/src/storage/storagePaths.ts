import { lstatSync, readdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { TargetName } from "../targets";

/** A signing fingerprint: the SHA-256 of a signing public key, in hex. */
const SIGNING_FINGERPRINT = /^[0-9a-f]{64}$/u;

interface DataDirEnvironment {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly platform: string;
}

/**
 * The directory the CLI keeps local data under: `TEARLEADS_DATA_DIR`, or the
 * platform's place for application data. Null on a platform with neither.
 */
export function resolveDataDir({
  env,
  homeDir,
  platform,
}: DataDirEnvironment): string | null {
  const { TEARLEADS_DATA_DIR: override, XDG_DATA_HOME: xdg } = env;
  if (override) {
    // A relative path would name a different store from each directory.
    if (!isAbsolute(override)) {
      throw new Error("TEARLEADS_DATA_DIR must be an absolute path.");
    }
    return override;
  }
  if (platform === "darwin") {
    return join(homeDir, "Library", "Application Support", "tearleads", "cli");
  }
  if (platform === "linux") {
    // The XDG specification says to ignore a relative XDG_DATA_HOME.
    const base =
      xdg && isAbsolute(xdg) ? xdg : join(homeDir, ".local", "share");
    return join(base, "tearleads", "cli");
  }
  return null;
}

/** Where one identity's local data for one target lives. */
export interface StoreLocation {
  readonly blobDirectory: string;
  readonly databaseFile: string;
  readonly directory: string;
  readonly lockFile: string;
  readonly signingFingerprint: string;
}

/** The directory holding every identity's store for `target`. */
export function targetDirectory(dataDir: string, target: TargetName): string {
  return join(dataDir, target);
}

function storeLocation(
  dataDir: string,
  target: TargetName,
  signingFingerprint: string,
): StoreLocation {
  const directory = join(targetDirectory(dataDir, target), signingFingerprint);
  return {
    blobDirectory: join(directory, "blobs"),
    databaseFile: join(directory, "state.db"),
    directory,
    lockFile: join(directory, "lock"),
    signingFingerprint,
  };
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/**
 * The stores saved for `target`, one per identity, in fingerprint order.
 * Entries that are not a real directory named for a fingerprint are no store
 * of ours and are left out, so nothing reads or removes them.
 */
export function listStores(
  dataDir: string,
  target: TargetName,
): StoreLocation[] {
  const directory = targetDirectory(dataDir, target);
  try {
    // Reading through a link would list, and later clear, another directory.
    if (lstatSync(directory).isSymbolicLink()) {
      throw new Error(
        `${directory} is a symbolic link; local data must be in a real directory.`,
      );
    }
    return readdirSync(directory, { withFileTypes: true })
      .filter(
        (entry) => entry.isDirectory() && SIGNING_FINGERPRINT.test(entry.name),
      )
      .map((entry) => entry.name)
      .sort()
      .map((name) => storeLocation(dataDir, target, name));
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}
