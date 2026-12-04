import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  codeReferenceIssues,
  isCodeReferenceDocument,
  linkCodeReferences,
} from "../docCodeReferences";
import {
  checkDocuments,
  documentsToCheck,
  listRepositoryFiles,
  repositoryFiles,
} from "../docLinks";
import { sourceReader, symbolLinkIssues } from "../docSymbolLinks";
import { probeExternalLinks } from "../externalLinks";
import { headingAnchors, markdownTargets, slugify } from "../markdownScan";
import { isolatedGitEnv } from "./fixture.testUtils";

const linter = resolve(import.meta.dir, "../lintDocLinks.ts");
const repoRoot = resolve(import.meta.dir, "../../..");

function fixture(files: Record<string, string>) {
  const cwd = mkdtempSync(join(tmpdir(), "tearleads-doc-links-"));
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), source);
  }
  const env = isolatedGitEnv();
  for (const args of [
    ["init", "-q"],
    ["add", "-A"],
  ]) {
    const git = Bun.spawnSync(["git", ...args], { cwd, env, stderr: "pipe" });
    expect(git.exitCode, git.stderr.toString()).toBe(0);
  }
  const lint = (...args: string[]) => {
    const result = Bun.spawnSync(
      [process.execPath, linter, "--check-root", cwd, ...args],
      {
        cwd,
        env,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return {
      code: result.exitCode,
      output: result.stdout.toString() + result.stderr.toString(),
    };
  };
  return { cwd, lint };
}

test("the repository's documentation links are valid", () => {
  const repo = repositoryFiles(repoRoot, listRepositoryFiles(repoRoot));
  const documents = documentsToCheck(repo);
  const { issues } = checkDocuments(repo, documents);
  const read = sourceReader(repoRoot);
  for (const document of documents) {
    const source = readFileSync(join(repoRoot, document), "utf8");
    if (isCodeReferenceDocument(document)) {
      issues.push(...codeReferenceIssues(repo, document, source));
    }
    issues.push(...symbolLinkIssues(repo, document, source, read));
  }
  expect(issues).toEqual([]);
});

test("slugs follow GitHub's heading anchors", () => {
  expect(slugify("Access Epoch")).toBe("access-epoch");
  expect(slugify("`kek-log` & Bridges — v2")).toBe("kek-log--bridges--v2");
  expect(slugify("**Bold** _emphasis_ snake_case")).toBe(
    "bold-emphasis-snake_case",
  );
  expect(slugify("[Linked](./x.md) heading")).toBe("linked-heading");
  const anchors = headingAnchors(
    '# Title\n\n## Repeat\n\n## Repeat\n\nSetext\n------\n\n<a id="pinned"></a>\n\n```md\n## Not a heading\n```\n',
  );
  expect([...anchors].sort()).toEqual(
    ["pinned", "repeat", "repeat-1", "setext", "title"].sort(),
  );
  // A literal "A-1" heading takes that slug, so the second "A" skips to a-2.
  expect([...headingAnchors("# A\n\n# A-1\n\n# A\n")]).toEqual([
    "a",
    "a-1",
    "a-2",
  ]);
});

test("links inside code are ignored", () => {
  const targets = markdownTargets(
    'Use `[x](missing.md)` and\n\n```\n[y](missing.md)\n```\n\n[z](real.md "Title") <https://example.org/a> https://example.net/b.\n',
  );
  expect(targets.map((target) => target.target)).toEqual([
    "real.md",
    "https://example.org/a",
    "https://example.net/b",
  ]);
});

test("broken files, fragments, lines, and repository URLs fail", () => {
  const { lint } = fixture({
    "docs/guide.md": [
      "# Guide",
      "",
      "[ok](./other.md#second-part) [dir](../src/) [line](../src/a.ts#L2)",
      "[missing](./nope.md) [anchor](./other.md#nope) [self](#nope)",
      "[past](../src/a.ts#L9) [escape](../../outside.md)",
      "[phantom](../src/a.ts#L3) [case](./other.md#Second-Part)",
      "[zero](../src/a.ts#L0) [reversed](../src/a.ts#L2-L1)",
      "[remote](https://github.com/a2f0/tearleads/blob/main/docs/gone.md)",
      "",
    ].join("\n"),
    "docs/other.md": "# Other\n\n## Second Part\n",
    "src/a.ts": "export {};\n// two\n",
  });
  const result = lint();
  expect(result.code).toBe(1);
  expect(result.output).toContain("./nope.md: target does not exist");
  expect(result.output).toContain(
    "no heading or anchor #nope in docs/other.md",
  );
  expect(result.output).toContain(
    "no heading or anchor #nope in docs/guide.md",
  );
  expect(result.output).toContain("line 9 is past the end of src/a.ts");
  expect(result.output).toContain(
    "line 3 is past the end of src/a.ts (2 lines)",
  );
  expect(result.output).toContain("no heading or anchor #Second-Part");
  expect(result.output).toContain("#L0 is not a line range");
  expect(result.output).toContain("#L2-L1 is not a line range");
  expect(result.output).toContain("link leaves the repository");
  expect(result.output).toContain("docs/gone.md: target does not exist");
  expect(result.output).not.toContain("second-part:");
  expect(result.output).toContain("10 documentation link problem(s)");
});

test("untracked targets fail, and untracked documents are not read", () => {
  const { cwd, lint } = fixture({
    "docs/guide.md": "# Guide\n\n[draft](./draft.md)\n",
  });
  writeFileSync(join(cwd, "docs/draft.md"), "[broken](./nope.md)\n");
  const result = lint();
  expect(result.code).toBe(1);
  expect(result.output).toContain(
    "./draft.md: target is not tracked by Git, so other checkouts lack it",
  );
  expect(result.output).not.toContain("nope.md");
});

test("code references in published docs must be links, and --fix links them", () => {
  const source = [
    "See `src/a.ts`, `src/a.ts:2`, `src/`, `src/{a,b}.ts`, `src/<name>.ts`,",
    "`missing/file.ts`, and [`src/a.ts`](../src/a.ts).",
    "",
  ].join("\n");
  const { cwd, lint } = fixture({
    "docs/guide.md": source,
    "notes/guide.md": source,
    "src/a.ts": "export {};\n// two\n",
  });
  const failed = lint();
  expect(failed.code).toBe(1);
  expect(failed.output).toContain("docs/guide.md:1:5 src/a.ts: unlinked");
  expect(failed.output).not.toContain("notes/guide.md");
  expect(failed.output).toContain("3 documentation link problem(s)");

  const fixed = lint("--fix");
  expect(fixed.code).toBe(0);
  expect(readFileSync(join(cwd, "docs/guide.md"), "utf8")).toBe(
    [
      "See [`src/a.ts`](../src/a.ts), [`src/a.ts:2`](../src/a.ts#L2), [`src/`](../src/), `src/{a,b}.ts`, `src/<name>.ts`,",
      "`missing/file.ts`, and [`src/a.ts`](../src/a.ts).",
      "",
    ].join("\n"),
  );
});

test("a symbol link must name a declaration of its target, and --fix relinks it", () => {
  const { cwd, lint } = fixture({
    "notes/guide.md": "Read [`Moved`](../src/a.ts).\n",
    "src/a.ts": "export {};\n",
    "src/b.ts": "export class Moved {}\n",
  });
  const failed = lint();
  expect(failed.code).toBe(1);
  expect(failed.output).toContain(
    "notes/guide.md:1:16 ../src/a.ts: `Moved` is not declared at the top level of src/a.ts; src/b.ts declares it",
  );
  const fixed = lint("--fix");
  expect(fixed.code, fixed.output).toBe(0);
  expect(readFileSync(join(cwd, "notes/guide.md"), "utf8")).toBe(
    "Read [`Moved`](../src/b.ts).\n",
  );
});

test("named documents keep host path separators and stay in the checkout", () => {
  const name = process.platform === "win32" ? "docs/note.md" : "docs/a\\b.md";
  const { cwd, lint } = fixture({
    [name]: "Read `src/a.ts`.\n",
    "src/a.ts": "",
  });
  const result = lint("--fix", join(cwd, name));
  expect(result.code, result.output).toBe(0);
  expect(readFileSync(join(cwd, name), "utf8")).toContain("](../src/a.ts)");
  const outside = lint("--fix", dirname(cwd));
  expect(outside.code).toBe(1);
  expect(outside.output).toContain("outside the checkout");
});

test("linking is idempotent", () => {
  const repo = repositoryFiles("/", ["src/a.ts"]);
  const once = linkCodeReferences(repo, "docs/x.md", "Read `src/a.ts`.\n");
  expect(linkCodeReferences(repo, "docs/x.md", once)).toBe(once);
});

test("reference-style links already link their code spans", () => {
  const repo = repositoryFiles("/", ["src/a.ts"]);
  const source =
    "Read [`src/a.ts`][source] and [`src/a.ts`][].\n\n[source]: ../src/a.ts\n[`src/a.ts`]: ../src/a.ts\n";
  expect(codeReferenceIssues(repo, "docs/x.md", source)).toEqual([]);
  expect(linkCodeReferences(repo, "docs/x.md", source)).toBe(source);
});

test("external probes fail only on proven dead links", async () => {
  const live = Bun.serve({
    port: 0,
    fetch: (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/" || pathname === "/ok") return new Response("ok");
      if (pathname === "/head-only-fails" && request.method === "GET") {
        return new Response("ok");
      }
      if (pathname === "/private") return new Response("", { status: 403 });
      return new Response("", { status: pathname === "/gone" ? 410 : 404 });
    },
  });
  // A bot wall that answers 404 everywhere, home page included.
  const walled = Bun.serve({
    port: 0,
    fetch: () => new Response("", { status: 404 }),
  });
  try {
    const link = (url: string) => ({ file: "docs/x.md", line: 1, url });
    const results = await probeExternalLinks(
      [
        link(`${live.url}ok#section`),
        link(`${live.url}head-only-fails`),
        link(`${live.url}missing`),
        link(`${live.url}gone`),
        link(`${live.url}private`),
        link(`${walled.url}page`),
        // Nothing listens on port 1: a refused connection is not proof.
        link("http://127.0.0.1:1/refused"),
        link("https://example.com/never-probed"),
      ],
      { skipHosts: /^example\.com$/ },
    );
    expect(
      Object.fromEntries(
        results.map((result) => [new URL(result.url).pathname, result.status]),
      ),
    ).toEqual({
      "/ok": "ok",
      "/head-only-fails": "ok",
      "/missing": "broken",
      "/gone": "broken",
      "/private": "unverified",
      "/page": "unverified",
      "/refused": "unverified",
    });
  } finally {
    live.stop(true);
    walled.stop(true);
  }
});
