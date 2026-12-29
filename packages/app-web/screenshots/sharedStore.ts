import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// A linked clone's `.screenshots` or `.videos` is a symlink into the
// matrix-artifacts store (`<store>/<project>/<subdir>`) that every clone of
// this repository shares. Only `agent-tool <command> capture` may write there:
// it takes the project's lock (`<store>/<project>/<lock>`, naming its pid,
// host, checkout, and start time), writes a matching `running` record to
// `<link>/capture.json`, and then runs `bun run <command>` as its child. A
// capture is admitted only when that lock and record name this clone and host
// and the lock's holder is this process or one of its ancestors, so a stale
// record, another clone's capture, or an unrelated run in this clone cannot
// write artifacts under someone else's provenance. An unlinked clone keeps a
// plain local directory and captures directly.

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);

export interface SharedCaptureStoreConfig {
  readonly link: string;
  readonly lock: string;
  readonly command: string;
  readonly noun: string;
}

export const SCREENSHOT_CAPTURE_STORE: SharedCaptureStoreConfig = {
  link: ".screenshots",
  lock: ".capture.lock",
  command: "screenshots",
  noun: "screenshot",
};

export const VIDEO_CAPTURE_STORE: SharedCaptureStoreConfig = {
  link: ".videos",
  lock: ".videos.capture.lock",
  command: "videos",
  noun: "video",
};

function refusalMessage(store: SharedCaptureStoreConfig): string {
  return `${store.link} links to the shared ${store.noun} store; capture through \`agent-tool ${store.command} capture --apply\`, which locks the store and records the capture.`;
}

interface CaptureLock {
  pid?: number;
  host?: string;
  checkout?: string;
  startedAt?: string;
}

interface CaptureRecord extends CaptureLock {
  status?: string;
}

function isSymlink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function resolved(file: string): string | undefined {
  try {
    return realpathSync(file);
  } catch {
    return undefined;
  }
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function parentOf(pid: number): number | undefined {
  const result = spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], {
    encoding: "utf8",
  });
  const parent = Number.parseInt(result.stdout?.trim() ?? "", 10);
  return Number.isInteger(parent) && parent > 0 ? parent : undefined;
}

/** This process and its ancestors, nearest first. */
function processChain(): number[] {
  const chain = [process.pid];
  let pid: number | undefined = process.ppid;
  while (pid !== undefined && pid > 1 && chain.length < 64) {
    chain.push(pid);
    pid = parentOf(pid);
  }
  return chain;
}

function namesThisClone(
  entry: CaptureLock | undefined,
  repoRoot: string,
): boolean {
  return (
    entry?.host === hostname() &&
    typeof entry.checkout === "string" &&
    resolved(entry.checkout) === resolved(repoRoot)
  );
}

/** Refuses a capture into a shared store that `agent-tool <command> capture` did not start. */
export function assertSharedCaptureRecorded(
  repoRoot = REPO_ROOT,
  chain: () => number[] = processChain,
  storeConfig: SharedCaptureStoreConfig = SCREENSHOT_CAPTURE_STORE,
): void {
  const linkDir = path.join(repoRoot, storeConfig.link);
  if (!isSymlink(linkDir)) {
    return;
  }
  const refusal = refusalMessage(storeConfig);
  const store = resolved(linkDir);
  if (store === undefined) {
    throw new Error(refusal);
  }
  const lock = readJson<CaptureLock>(
    path.join(path.dirname(store), storeConfig.lock),
  );
  const record = readJson<CaptureRecord>(path.join(store, "capture.json"));
  if (
    record?.status !== "running" ||
    !namesThisClone(lock, repoRoot) ||
    !namesThisClone(record, repoRoot) ||
    lock?.startedAt === undefined ||
    record.startedAt !== lock.startedAt ||
    typeof lock.pid !== "number" ||
    !chain().includes(lock.pid)
  ) {
    throw new Error(refusal);
  }
}

// Playwright's setup hook also guards direct CLI runs that skip prescreenshots.
export default function setupSharedCapture(): void {
  assertSharedCaptureRecorded();
}

if (import.meta.main) {
  assertSharedCaptureRecorded();
}
