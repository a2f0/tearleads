import { afterEach, expect, test } from "bun:test";
import {
  mkdtemp,
  readFile,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  createCaptureWriter,
  readBoundedCaptureEnv,
  readCaptureFile,
} from "./captureFile";

const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function directory(): Promise<string> {
  const path = await mkdtemp(resolve(tmpdir(), "capture-file-"));
  directories.push(path);
  return path;
}

test("a written capture is read whole", async () => {
  const path = resolve(await directory(), "capture.jsonl");
  await writeFile(path, '{"phaseEnd":"a","requests":1}\n');
  expect(await readCaptureFile(path)).toBe('{"phaseEnd":"a","requests":1}\n');
});

test("a capture that was never written reads as null", async () => {
  expect(
    await readCaptureFile(resolve(await directory(), "none.jsonl")),
  ).toBeNull();
});

test("any other read error is thrown", async () => {
  await expect(readCaptureFile(await directory())).rejects.toThrow();
});

test("a capture writer opens its file once, at the first write", async () => {
  const path = resolve(await directory(), "capture.jsonl");
  const write = createCaptureWriter(path);
  expect(await readCaptureFile(path)).toBeNull();
  write("first\n");
  write("second\n");
  expect(await readFile(path, "utf8")).toBe("first\nsecond\n");
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  // Writes go to the descriptor it opened, not to a file reopened by name.
  await unlink(path);
  write("third\n");
  expect(await readCaptureFile(path)).toBeNull();
});

test("readBoundedCaptureEnv validates output path and optional positive limit", () => {
  expect(
    readBoundedCaptureEnv(
      { PERF_OUT: "/tmp/out.jsonl" },
      "PERF_OUT",
      "PERF_LIMIT",
      500,
    ),
  ).toEqual({ out: "/tmp/out.jsonl", limit: 500 });
  expect(
    readBoundedCaptureEnv(
      { PERF_OUT: "/tmp/out.jsonl", PERF_LIMIT: "42" },
      "PERF_OUT",
      "PERF_LIMIT",
      500,
    ),
  ).toEqual({ out: "/tmp/out.jsonl", limit: 42 });
  expect(() =>
    readBoundedCaptureEnv({}, "PERF_OUT", "PERF_LIMIT", 500),
  ).toThrow("PERF_OUT must name the capture file.");
  for (const invalid of ["0", "abc", "-1"]) {
    expect(() =>
      readBoundedCaptureEnv(
        { PERF_OUT: "/tmp/out.jsonl", PERF_LIMIT: invalid },
        "PERF_OUT",
        "PERF_LIMIT",
        500,
      ),
    ).toThrow("PERF_LIMIT must be a positive integer.");
  }
});
