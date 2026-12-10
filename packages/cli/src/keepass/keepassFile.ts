import { constants } from "node:fs";
import { lstat, open, rm, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { errorCode } from "../storage/errorCode";

// A path that exists by the time it is written, a link included, is refused
// rather than overwritten or followed.
const CREATE_FILE =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_NOFOLLOW;
// A password database is its owner's alone; umask can only narrow this.
const FILE_MODE = 0o600;

function exists(file: string): Error {
  return new Error(
    `${file} already exists; export to a new file, so nothing is overwritten.`,
  );
}

async function statOrNull(
  path: string,
  read: typeof lstat | typeof stat,
): Promise<Awaited<ReturnType<typeof stat>> | null> {
  try {
    return await read(path);
  } catch (error) {
    // ENOTDIR: a file stands where a folder on the path should be.
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

/**
 * Checks that `file` (an absolute path) can take an export: nothing is there,
 * not even a link, and its folder is. Writes nothing, so a command can check
 * before it signs in.
 */
export async function checkKeepassTarget(file: string): Promise<void> {
  if (await statOrNull(file, lstat)) throw exists(file);
  const folder = dirname(file);
  if (!(await statOrNull(folder, stat))?.isDirectory()) {
    throw new Error(`No folder at ${folder} to write ${basename(file)} into.`);
  }
}

/**
 * Writes a database's bytes to `file`, created new and readable only by its
 * owner (`0600`). Nothing already there is overwritten; a write that fails
 * partway removes the file it made.
 */
export async function writeKeepassFile(
  file: string,
  bytes: Uint8Array,
): Promise<void> {
  const handle = await open(file, CREATE_FILE, FILE_MODE).catch(
    (error: unknown) => {
      throw errorCode(error) === "EEXIST" || errorCode(error) === "ELOOP"
        ? exists(file)
        : error;
    },
  );
  let written = false;
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    written = true;
  } finally {
    try {
      await handle.close();
    } finally {
      // A cleanup failure must not hide why the write failed.
      if (!written) await rm(file, { force: true }).catch(() => undefined);
    }
  }
}
