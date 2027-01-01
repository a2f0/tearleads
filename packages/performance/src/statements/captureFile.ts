import { openSync, writeSync } from "node:fs";
import { readFile } from "node:fs/promises";

/**
 * A capture file's text, or null when none was written: the preload creates
 * it with its first record, so a run that sent no statement and ended no
 * phase leaves none. Any other read error is thrown.
 */
export async function readCaptureFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (Reflect.get(Object(error), "code") === "ENOENT") return null;
    throw error;
  }
}

/** Reads required capture output path and optional positive-integer record limit. */
export function readBoundedCaptureEnv(
  env: Readonly<Record<string, string | undefined>>,
  outKey: string,
  limitKey: string,
  defaultLimit: number,
): { readonly out: string; readonly limit: number } {
  const out = env[outKey];
  if (!out) {
    throw new Error(`${outKey} must name the capture file.`);
  }
  const rawLimit = env[limitKey];
  if (rawLimit !== undefined && !/^[1-9]\d*$/u.test(rawLimit)) {
    throw new Error(`${limitKey} must be a positive integer.`);
  }
  return {
    out,
    limit: rawLimit === undefined ? defaultLimit : Number(rawLimit),
  };
}

/**
 * Appends text to a capture file, owner-only. It opens the file once, at the
 * first write, so a run that records nothing leaves no file and the process
 * being measured does not reopen it for each of up to a million records. The
 * descriptor closes when the process exits.
 */
export function createCaptureWriter(path: string): (text: string) => void {
  let descriptor: number | undefined;
  return (text) => {
    descriptor ??= openSync(path, "a", 0o600);
    const bytes = Buffer.from(text);
    for (let offset = 0; offset < bytes.length; )
      offset += writeSync(descriptor, bytes, offset);
  };
}
