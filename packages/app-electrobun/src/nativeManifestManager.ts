import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  rename,
  rm,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { NativeBridgeStatusError, ScopedWipeLock } from "./nativeScopedLock";

export const ELECTROBUN_MANIFEST_DIR_NAME = "native-keyring";
export const MAX_NATIVE_MANIFEST_BYTES = 64 * 1024;

const SCOPE_HASH_PATTERN = /^[0-9a-f]{64}$/u;
const UTF8_ENCODER = new TextEncoder();
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });
const O_NOFOLLOW_FLAG =
  typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;

export type NativeManifestErrorCode = "invalid" | "io";

export class NativeManifestError extends NativeBridgeStatusError<NativeManifestErrorCode> {
  constructor(code: NativeManifestErrorCode, message: string, status: number) {
    super("NativeManifestError", code, message, status);
  }
}

export interface NativeManifestCreateResult {
  readonly created: boolean;
  readonly manifestJson: string;
}

export interface NativeManifestManagerOptions {
  readonly manifestDir: string;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const code = Reflect.get(error, "code");
  return typeof code === "string" ? code : undefined;
}

function ioError(prefix: string, error: unknown): NativeManifestError {
  if (error instanceof NativeManifestError) {
    return error;
  }
  const detail = error instanceof Error ? error.message : String(error);
  return new NativeManifestError("io", `${prefix}: ${detail}`, 500);
}

function assertScopeHash(scopeHash: string): void {
  if (!SCOPE_HASH_PATTERN.test(scopeHash)) {
    throw new NativeManifestError(
      "invalid",
      "scopeHash must be a 64-character lowercase hex digest.",
      400,
    );
  }
}

function assertJsonObject(
  text: string,
  code: NativeManifestErrorCode,
  status: number,
  label: string,
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new NativeManifestError(code, `${label} must be valid JSON.`, status);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new NativeManifestError(
      code,
      `${label} must be a JSON object.`,
      status,
    );
  }
}

function validateManifestPayload(manifestJson: string): Uint8Array {
  if (manifestJson.length === 0) {
    throw new NativeManifestError(
      "invalid",
      "manifestJson must be a non-empty UTF-8 JSON object.",
      400,
    );
  }
  const bytes = UTF8_ENCODER.encode(manifestJson);
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_NATIVE_MANIFEST_BYTES) {
    throw new NativeManifestError(
      "invalid",
      `manifestJson exceeds ${MAX_NATIVE_MANIFEST_BYTES} bytes.`,
      400,
    );
  }
  assertJsonObject(manifestJson, "invalid", 400, "manifestJson");
  return bytes;
}

async function directoryExistsAndIsReal(dirPath: string): Promise<boolean> {
  try {
    const stat = await lstat(dirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new NativeManifestError(
        "io",
        "Native keyring directory path is not a real directory.",
        500,
      );
    }
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return false;
    }
    throw ioError("Failed to inspect native keyring directory", error);
  }
}

async function ensurePrivateDirectory(dirPath: string): Promise<void> {
  if (!(await directoryExistsAndIsReal(dirPath))) {
    try {
      await mkdir(dirPath, { mode: 0o700, recursive: true });
    } catch (error) {
      throw ioError("Failed to create native keyring directory", error);
    }
    if (!(await directoryExistsAndIsReal(dirPath))) {
      throw new NativeManifestError(
        "io",
        "Native keyring directory could not be verified after creation.",
        500,
      );
    }
  }
  await chmod(dirPath, 0o700).catch(() => undefined);
}

/**
 * Inspects `filePath` via `lstat`, returning `false` on `ENOENT`, `true` for a
 * regular file, and throwing `NativeManifestError("io", ...)` for symlinks or
 * non-regular entries.
 */
async function inspectExistingRegularFile(
  filePath: string,
  actionLabel: string,
): Promise<boolean> {
  try {
    const linkStat = await lstat(filePath);
    if (linkStat.isSymbolicLink()) {
      throw new NativeManifestError(
        "io",
        `Refusing to ${actionLabel} symlink at native keyring manifest path.`,
        500,
      );
    }
    if (!linkStat.isFile()) {
      throw new NativeManifestError(
        "io",
        `Refusing to ${actionLabel} non-regular native keyring manifest path.`,
        500,
      );
    }
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return false;
    }
    throw ioError("Failed to inspect native keyring manifest", error);
  }
}

async function openManifestNoFollow(
  filePath: string,
): Promise<Awaited<ReturnType<typeof open>> | null> {
  try {
    return await open(filePath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") {
      return null;
    }
    if (code === "ELOOP") {
      throw new NativeManifestError(
        "io",
        "Refusing to follow symlink at native keyring manifest path.",
        500,
      );
    }
    throw ioError("Failed to open native keyring manifest", error);
  }
}

function decodeStoredManifestBytes(raw: Uint8Array): string {
  if (raw.byteLength === 0 || raw.byteLength > MAX_NATIVE_MANIFEST_BYTES) {
    throw new NativeManifestError(
      "io",
      "Stored native keyring manifest exceeds size limit.",
      500,
    );
  }
  let text: string;
  try {
    text = UTF8_FATAL_DECODER.decode(raw);
  } catch {
    throw new NativeManifestError(
      "io",
      "Stored native keyring manifest is not valid UTF-8.",
      500,
    );
  }
  assertJsonObject(text, "io", 500, "Stored native keyring manifest");
  return text;
}

async function readRegularManifestNoFollow(
  filePath: string,
  dirPath: string,
): Promise<string | null> {
  if (!(await directoryExistsAndIsReal(dirPath))) {
    return null;
  }
  if (!(await inspectExistingRegularFile(filePath, "read"))) {
    return null;
  }
  const fh = await openManifestNoFollow(filePath);
  if (!fh) {
    return null;
  }
  try {
    const fdStat = await fh.stat();
    if (!fdStat.isFile()) {
      throw new NativeManifestError(
        "io",
        "Native keyring manifest path is not a regular file.",
        500,
      );
    }
    if (fdStat.size <= 0 || fdStat.size > MAX_NATIVE_MANIFEST_BYTES) {
      throw new NativeManifestError(
        "io",
        "Stored native keyring manifest has an invalid size.",
        500,
      );
    }
    return decodeStoredManifestBytes(await fh.readFile());
  } finally {
    await fh.close().catch(() => undefined);
  }
}

async function fsyncDirectoryBestEffort(dirPath: string): Promise<void> {
  const dirFlag =
    typeof fsConstants.O_DIRECTORY === "number" ? fsConstants.O_DIRECTORY : 0;
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(dirPath, fsConstants.O_RDONLY | dirFlag | O_NOFOLLOW_FLAG);
    await fh.sync();
  } catch {
    // Best-effort POSIX durability; Windows and some filesystems reject directory fsync.
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

async function writeTempFileSynced(
  tmpPath: string,
  payload: Uint8Array,
): Promise<void> {
  const createFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    O_NOFOLLOW_FLAG;
  const fh = await open(tmpPath, createFlags, 0o600);
  try {
    await fh.writeFile(payload);
    await fh.sync();
  } catch (error) {
    await fh.close().catch(() => undefined);
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
  await fh.close();
  await chmod(tmpPath, 0o600).catch(() => undefined);
}

async function writeManifestAtomicallyNoFollow(
  filePath: string,
  dirPath: string,
  scopeHash: string,
  payload: Uint8Array,
  requireAbsent: boolean,
): Promise<void> {
  await ensurePrivateDirectory(dirPath);
  const tmpPath = join(
    dirPath,
    `.${scopeHash}.${randomBytes(8).toString("hex")}.tmp`,
  );
  let renamed = false;
  try {
    await writeTempFileSynced(tmpPath, payload);
    const exists = await inspectExistingRegularFile(filePath, "overwrite");
    if (exists && requireAbsent) {
      throw new NativeManifestError(
        "io",
        "Native keyring manifest already exists.",
        500,
      );
    }
    await rename(tmpPath, filePath);
    renamed = true;
    await fsyncDirectoryBestEffort(dirPath);
  } catch (error) {
    throw ioError("Failed to write native keyring manifest", error);
  } finally {
    if (!renamed) {
      await unlink(tmpPath).catch(() => undefined);
    }
  }
}

async function deleteRegularManifestNoFollow(
  filePath: string,
  dirPath: string,
): Promise<void> {
  if (!(await directoryExistsAndIsReal(dirPath))) {
    return;
  }
  if (!(await inspectExistingRegularFile(filePath, "delete"))) {
    return;
  }
  try {
    await unlink(filePath);
    await fsyncDirectoryBestEffort(dirPath);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      throw ioError("Failed to delete native keyring manifest", error);
    }
  }
}

async function wipeManifestDirOrSymlink(dirPath: string): Promise<void> {
  try {
    const stat = await lstat(dirPath);
    if (stat.isSymbolicLink()) {
      await unlink(dirPath);
      return;
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return;
    }
    throw ioError("Failed to inspect native keyring directory", error);
  }
  await rm(dirPath, { force: true, recursive: true });
}

/**
 * Native file-backed persistence for encrypted local keyring manifests in the
 * Electrobun Bun main process (`Utils.paths.userData/native-keyring/`).
 *
 * Stores each manifest under `<manifestDir>/<scopeHash>.json` with `0700`/`0600`
 * POSIX permissions, symlink refusal, and crash-safe temp-file write + `fsync`
 * + atomic rename so WebView origin eviction cannot lose desktop keyring
 * manifests.
 */
export class NativeManifestManager {
  private readonly manifestDir: string;
  private readonly scopedLock = new ScopedWipeLock();

  constructor(options: NativeManifestManagerOptions) {
    if (options.manifestDir.trim().length === 0) {
      throw new Error("Native manifest directory must be non-empty.");
    }
    this.manifestDir = options.manifestDir;
  }

  async load(scopeHash: string): Promise<string | null> {
    assertScopeHash(scopeHash);
    return this.scopedLock.withKey(scopeHash, () =>
      readRegularManifestNoFollow(
        this.manifestPath(scopeHash),
        this.manifestDir,
      ),
    );
  }

  async createIfAbsent(
    scopeHash: string,
    manifestJson: string,
  ): Promise<NativeManifestCreateResult> {
    assertScopeHash(scopeHash);
    const payload = validateManifestPayload(manifestJson);
    return this.scopedLock.withKey(scopeHash, async () => {
      const existing = await readRegularManifestNoFollow(
        this.manifestPath(scopeHash),
        this.manifestDir,
      );
      if (existing !== null) {
        return { created: false, manifestJson: existing };
      }
      await writeManifestAtomicallyNoFollow(
        this.manifestPath(scopeHash),
        this.manifestDir,
        scopeHash,
        payload,
        true,
      );
      return { created: true, manifestJson };
    });
  }

  async save(scopeHash: string, manifestJson: string): Promise<void> {
    assertScopeHash(scopeHash);
    const payload = validateManifestPayload(manifestJson);
    return this.scopedLock.withKey(scopeHash, () =>
      writeManifestAtomicallyNoFollow(
        this.manifestPath(scopeHash),
        this.manifestDir,
        scopeHash,
        payload,
        false,
      ),
    );
  }

  async delete(scopeHash: string): Promise<void> {
    assertScopeHash(scopeHash);
    return this.scopedLock.withKey(scopeHash, () =>
      deleteRegularManifestNoFollow(
        this.manifestPath(scopeHash),
        this.manifestDir,
      ),
    );
  }

  async wipeAll(): Promise<void> {
    await this.scopedLock.withWipe(() =>
      wipeManifestDirOrSymlink(this.manifestDir),
    );
  }

  private manifestPath(scopeHash: string): string {
    return join(this.manifestDir, `${scopeHash}.json`);
  }
}
