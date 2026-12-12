#!/usr/bin/env bun
// Corpus helpers for scripts/runLibfuzzer.sh.
//
//   hydrate <seeds-dir> <out-dir> <manifest>
//     Writes each committed ASCII `.hex` seed file (format documented in
//     crates/tearleads-fuzz/src/seeds.rs) as a binary libFuzzer corpus folder
//     under <out-dir>, and a `<target>\t<corpus-dir>\t<count>` manifest line
//     per file. The repository stays free of committed binary files.
//   targets <bolero-list-output> <targets-file>
//     Writes the sorted, unique test names from `cargo-bolero list` output.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, parse } from "node:path";

interface SeedFile {
  readonly seeds: readonly Uint8Array[];
  readonly target: string;
}

const targetHeader = "# target:";
const hexSeedPattern = /^(?:[0-9a-fA-F]{2})*$/;

function decodeSeed(line: string, location: string): Uint8Array {
  if (line === "empty") {
    return new Uint8Array();
  }
  if (!hexSeedPattern.test(line)) {
    throw new Error(
      `error: ${location}: invalid hex seed: expected even-length hex`,
    );
  }
  return Uint8Array.from(Buffer.from(line, "hex"));
}

export function parseSeedFile(path: string, text: string): SeedFile {
  let target: string | undefined;
  const seeds: Uint8Array[] = [];
  for (const [index, rawLine] of text.split(/\r\n|\r|\n/).entries()) {
    const line = rawLine.trim();
    const location = `${path}:${index + 1}`;
    if (line === "") {
      continue;
    }
    if (target === undefined) {
      if (!line.startsWith(targetHeader)) {
        throw new Error(
          `error: ${location}: expected '# target: <module>::<test_fn>'`,
        );
      }
      target = line.slice(targetHeader.length).trim();
      if (!target.includes("::")) {
        throw new Error(`error: ${location}: invalid target path '${target}'`);
      }
      continue;
    }
    if (!line.startsWith("#")) {
      seeds.push(decodeSeed(line, location));
    }
  }
  if (!target || seeds.length === 0) {
    throw new Error(`error: ${path}: missing target header or seeds`);
  }
  return { seeds, target };
}

export function parseBoleroTargets(listOutput: string): string[] {
  const targets = new Set<string>();
  for (const rawLine of listOutput.split(/\r\n|\r|\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) {
      continue;
    }
    const entry: unknown = JSON.parse(line);
    if (
      typeof entry === "object" &&
      entry !== null &&
      "test" in entry &&
      typeof entry.test === "string" &&
      entry.test !== ""
    ) {
      targets.add(entry.test);
    }
  }
  if (targets.size === 0) {
    throw new Error(
      "error: cargo-bolero list returned no targets for tearleads-fuzz",
    );
  }
  return [...targets].sort();
}

function hydrate(seedsDir: string, outDir: string, manifestPath: string) {
  const manifest: string[] = [];
  const seedFiles = readdirSync(seedsDir)
    .filter((name) => name.endsWith(".hex"))
    .sort();
  for (const name of seedFiles) {
    const path = join(seedsDir, name);
    const { seeds, target } = parseSeedFile(path, readFileSync(path, "utf8"));
    const corpusDir = join(outDir, parse(name).name);
    mkdirSync(corpusDir, { recursive: true });
    for (const [index, seed] of seeds.entries()) {
      const seedName = `seed-${String(index).padStart(3, "0")}`;
      writeFileSync(join(corpusDir, seedName), seed);
    }
    manifest.push(`${target}\t${corpusDir}\t${seeds.length}\n`);
  }
  writeFileSync(manifestPath, manifest.join(""));
}

function writeTargets(listPath: string, targetsPath: string) {
  const targets = parseBoleroTargets(readFileSync(listPath, "utf8"));
  writeFileSync(targetsPath, targets.map((target) => `${target}\n`).join(""));
}

function main(args: readonly string[]) {
  const [command, first, second, third] = args;
  if (command === "hydrate" && first && second && third && args.length === 4) {
    hydrate(first, second, third);
  } else if (command === "targets" && first && second && args.length === 3) {
    writeTargets(first, second);
  } else {
    throw new Error(
      "usage: libfuzzerCorpus.ts hydrate <seeds-dir> <out-dir> <manifest> | targets <bolero-list-output> <targets-file>",
    );
  }
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
