#!/usr/bin/env bun
// Takes one guard at a time out of the Rust code and expects its tests to fail.
// Only for branches named `test/guard-proofs-**`, which are never merged.
//
//   prepare <head> <list.json>...   writes the list for the branch (run locally)
//   prove <part> <parts>            runs one part of the list and records each result
//   table <folder>                  joins the recorded results of all parts
//
// A local list is {command, mutations: [{name, file, find, replace, also?, command?}]}.
// `find` has to occur exactly once. `command` is a `cargo … test …` command; its options
// before `test` are dropped, as they name files of one computer.
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";

/** Holds 1.jsonl, 2.jsonl and so on, as the source-shape check limits a file to 20,000 bytes. */
const LIST = ".github/guard-proofs";
const LIST_FILE_BYTES = 18_000;
const OWN_FILES = [
  `${LIST}/`,
  ".github/workflows/guard-proofs.yml",
  "scripts/testing/guardProofs.ts",
];
const RESULTS = "guard-proofs-results.jsonl";

interface Edit {
  file: string;
  find: string;
  replace: string;
}

interface Removal extends Edit {
  name: string;
  also?: Edit[];
  /** What follows `cargo test`. */
  test: string[];
}

interface LocalList {
  command?: string[];
  mutations: (Edit & { name: string; also?: Edit[]; command?: string[] })[];
}

type Status = "proven" | "not noticed" | "does not compile" | "unclear";

interface Result {
  name: string;
  status: Status;
  tests: string[];
  message: string;
}

interface TestRun {
  exitCode: number;
  output: string;
  passed: Set<string>;
  failed: string[];
}

function readList(): { head: string; removals: Removal[] } {
  const read = (file: number) =>
    readFileSync(`${LIST}/${file}.jsonl`, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const [{ head, files }, ...removals] = read(1);
  for (let file = 2; file <= files; file += 1) removals.push(...read(file));
  return { head, removals };
}

/** The files as they are, and as they are without the guard. */
function edited(removal: Edit & { also?: Edit[] }): {
  before: Map<string, string>;
  after: Map<string, string>;
} {
  const before = new Map<string, string>();
  const after = new Map<string, string>();
  for (const { file, find, replace } of [removal, ...(removal.also ?? [])]) {
    const text = after.get(file) ?? readFileSync(file, "utf8");
    if (!before.has(file)) before.set(file, text);
    const count = text.split(find).length - 1;
    if (count !== 1) throw new Error(`${count} matches in ${file}`);
    after.set(
      file,
      text.replace(find, () => replace),
    );
  }
  return { before, after };
}

function git(...args: string[]): string {
  const run = Bun.spawnSync(["git", ...args]);
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

function prepare(head: string, paths: string[]): void {
  const full = git("rev-parse", "--verify", `${head}^{commit}`);
  const removals: Removal[] = [];
  for (const path of paths) {
    const list: LocalList = JSON.parse(readFileSync(path, "utf8"));
    for (const { command, ...removal } of list.mutations) {
      const words = command ?? list.command ?? [];
      const start = words.indexOf("test");
      if (words[0] !== "cargo" || start < 0)
        throw new Error(`${removal.name}: not a cargo test command`);
      edited(removal);
      removals.push({ ...removal, test: words.slice(start + 1) });
    }
  }
  const names = new Set(removals.map((removal) => removal.name));
  if (names.size !== removals.length) throw new Error("a name occurs twice");
  const files = [""];
  for (const removal of removals) {
    const line = `${JSON.stringify(removal)}\n`;
    const last = files.at(-1) ?? "";
    if (Buffer.byteLength(last + line) > LIST_FILE_BYTES) files.push(line);
    else files[files.length - 1] = last + line;
  }
  files[0] = `${JSON.stringify({ head: full, files: files.length })}\n${files[0]}`;
  mkdirSync(LIST, { recursive: true });
  for (const [index, text] of files.entries())
    writeFileSync(`${LIST}/${index + 1}.jsonl`, text);
  console.log(`${removals.length} guards of ${full} written to ${LIST}`);
}

function runTests(args: string[]): TestRun {
  const run = Bun.spawnSync(["cargo", "test", "--locked", ...args], {
    cwd: "packages/core",
    stdout: "pipe",
    stderr: "pipe",
  });
  // The tests come last, because only the end is shown when they fail.
  const output = `${run.stderr}\n${run.stdout}`;
  const named = (end: string) =>
    [
      ...output.matchAll(new RegExp(`^test (\\S+).* \\.\\.\\. ${end}$`, "gm")),
    ].map((match) => match[1] ?? "");
  return {
    exitCode: run.exitCode ?? 1,
    output,
    passed: new Set(named("ok")),
    failed: named("FAILED"),
  };
}

/** What the first of the failed tests said. */
function messageOf(output: string): string {
  const said =
    /^thread '.*' .*panicked at (.*):\n([\s\S]*?)\n(?:note:|stack|\n)/m;
  const match = said.exec(output);
  if (!match) return "";
  const place = match[1]?.split("/").pop();
  return `${place}: ${match[2]?.replace(/\s+/g, " ").slice(0, 240)}`;
}

function tail(output: string): string {
  return output.trim().split("\n").slice(-60).join("\n");
}

function judge(removal: Removal, passedBefore: Set<string>): Result {
  const run = runTests(removal.test);
  const result = (status: Status, message: string): Result => ({
    name: removal.name,
    status,
    tests: run.failed,
    message,
  });
  if (run.exitCode === 0) return result("not noticed", "every test passed");
  if (run.output.includes("could not compile")) {
    const error = /^error(?:\[|:).*$/m.exec(run.output);
    return result("does not compile", error?.[0] ?? "");
  }
  if (run.failed.length === 0) {
    console.log(tail(run.output));
    return result("unclear", "the run failed, but no test did");
  }
  const unknown = run.failed.filter((test) => !passedBefore.has(test));
  if (unknown.length > 0)
    return result("unclear", `not passed before: ${unknown.join(", ")}`);
  return result("proven", messageOf(run.output));
}

/** The branch may differ from the pull request in its own files only. */
function assertOnlyOwnFiles(head: string): void {
  const changed = git("diff", "--name-only", head, "HEAD").split("\n");
  const others = changed.filter(
    (file) => file && !OWN_FILES.some((own) => file.startsWith(own)),
  );
  if (others.length > 0)
    throw new Error(`the code is not that of ${head}: ${others.join(", ")}`);
}

function prove(part: number, parts: number): void {
  const { head, removals } = readList();
  assertOnlyOwnFiles(head);
  const key = (removal: Removal) => removal.test.join(" ");
  // Those with the same tests together, so that less is compiled again.
  const sorted = [...removals].sort((a, b) =>
    key(a) < key(b) ? -1 : Number(key(a) > key(b)),
  );
  const mine = sorted.filter(
    (_, index) => Math.floor((index * parts) / sorted.length) === part - 1,
  );
  writeFileSync(RESULTS, "");
  const passed = new Map<string, Set<string>>();
  for (const removal of mine) {
    if (passed.has(key(removal))) continue;
    const run = runTests(removal.test);
    if (run.exitCode !== 0 || run.passed.size === 0) {
      console.log(tail(run.output));
      throw new Error(
        `with every guard in place, ${key(removal)}: ${run.failed.join(", ") || "no test ran"}`,
      );
    }
    console.log(`${run.passed.size} tests pass: ${key(removal)}`);
    passed.set(key(removal), run.passed);
  }
  for (const removal of mine) {
    const { before, after } = edited(removal);
    for (const [file, text] of after) writeFileSync(file, text);
    const result = judge(removal, passed.get(key(removal)) ?? new Set());
    for (const [file, text] of before) writeFileSync(file, text);
    appendFileSync(RESULTS, `${JSON.stringify(result)}\n`);
    console.log(`${result.status}: ${result.name} [${result.tests.length}]`);
  }
  if (git("diff", "--name-only")) throw new Error("a guard was not put back");
}

function table(folder: string): void {
  const { head, removals } = readList();
  const results = new Map<string, Result>();
  for (const path of new Bun.Glob(`**/${RESULTS}`).scanSync(folder)) {
    const lines = readFileSync(`${folder}/${path}`, "utf8").split("\n");
    for (const line of lines.filter(Boolean)) {
      const result: Result = JSON.parse(line);
      results.set(result.name, result);
    }
  }
  const cell = (text: string) =>
    text.replace(/\s+/g, " ").replaceAll("|", "\\|");
  const rows = removals.map(({ name }) => {
    const found = results.get(name);
    const tests = (found?.tests ?? []).map((test) => test.split("::").pop());
    const cells = [name, found?.status ?? "no result", tests.join(", ")];
    return `| ${[...cells, found?.message ?? ""].map(cell).join(" | ")} |`;
  });
  const proven = removals.filter(
    ({ name }) => results.get(name)?.status === "proven",
  ).length;
  const { GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_STEP_SUMMARY } = process.env;
  const text = `# ${proven} of ${removals.length} guards proven

Code: commit ${head}. Run: https://github.com/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}

| Without this guard | Result | Failed tests | First message |
| --- | --- | --- | --- |
${rows.join("\n")}
`;
  console.log(text);
  writeFileSync("guard-proofs.md", text);
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, text);
  if (proven !== removals.length) process.exitCode = 1;
}

const [command, ...args] = process.argv.slice(2);
if (command === "prepare" && args.length > 1) {
  prepare(args[0] ?? "", args.slice(1));
} else if (command === "prove" && args.length === 2) {
  prove(Number(args[0]), Number(args[1]));
} else if (command === "table" && args.length === 1) {
  table(args[0] ?? "");
} else {
  throw new Error("usage: guardProofs.ts prepare|prove|table …");
}
