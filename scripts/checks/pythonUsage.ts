import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

/**
 * The repository's tooling is Bun TypeScript or shell, and nothing it runs
 * needs Python (AGENTS.md, Script And Documentation Layout). This check fails
 * on tracked Python files and project manifests, and on tracked text that
 * invokes Python or installs its packages: an interpreter command or code
 * fence, `pip install`, or `setup-python`. Prose that names the language is
 * not matched.
 */

/** Tracked files allowed to name Python commands, each with its reason. */
export const pythonUsageExceptions = new Map([
  ["AGENTS.md", "states the rule this check enforces"],
  ["scripts/checks/pythonUsage.ts", "defines the patterns this check matches"],
  [
    "scripts/checks/staticAnalysis/pythonUsage.test.ts",
    "holds the fixtures this check must reject",
  ],
]);

/** Skill copies `agent-tool` manages; change them upstream, not here. */
const managedSkillsManifest = ".agent-tool-skills.json";

const pythonExtensions = [
  ".py",
  ".pyc",
  ".pyd",
  ".pyi",
  ".pyw",
  ".pyx",
  ".ipynb",
];
const pythonManifests = new Set([
  ".python-version",
  "Pipfile",
  "Pipfile.lock",
  "poetry.lock",
  "pyproject.toml",
  "setup.cfg",
  "tox.ini",
  "uv.lock",
]);
const requirementsFile = /(^|\/)requirements([\w.-]*\.txt|\/[^/]+\.txt)$/;

/**
 * Lowercase commands that run Python or install its packages: an interpreter
 * (`python`, `python3`, `python3.12.1`), a distribution package such as
 * `python3-pip`, and pip, pipx, uv, or poetry installs. Each must stand alone,
 * so `setup.py` text, `python.org`, the `lint:python-usage` name, and
 * identifiers such as `ansible_python_interpreter` are left alone; a trailing
 * period counts only at the end of a sentence. A word right after `-` or `.`
 * is skipped too, which keeps `setup-python` and `.python-version` from
 * matching twice. Prose that capitalizes the language passes. Python code
 * fences and the setup-python action are matched on their own.
 */
const commandWords = [
  "python([23](\\.[0-9]+)*)?",
  "python[23]?-(dev|full|is-python3|pip|venv)",
  "pip3?[[:space:]]+install",
  "pipenv",
  "pipx",
  "uvx",
  "uv[[:space:]]+(add|pip|python|run|sync|tool|venv)",
  "poetry[[:space:]]+(add|install|run)",
];
const pythonCommandPattern = [
  `(^|[^A-Za-z0-9_.-])(${commandWords.join("|")})([^A-Za-z0-9_.-]|\\.([^A-Za-z0-9]|$)|$)`,
  "```[[:space:]]*(ipython|py|pycon|python3?)([^A-Za-z0-9_-]|$)",
  "setup-python",
].join("|");

export interface PythonUsageViolation {
  readonly column?: number;
  readonly filePath: string;
  readonly line?: number;
  readonly text: string;
}

// Git inherits this process's environment: callers pass a root from checkRoot,
// which drops a hook's GIT_* variables so Git reads that checkout.
function git(root: string, args: readonly string[]) {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
}

function managedSkillFiles(root: string): Set<string> {
  const manifestPath = join(root, managedSkillsManifest);
  if (!existsSync(manifestPath)) return new Set();
  const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (
    typeof manifest === "object" &&
    manifest !== null &&
    "files" in manifest &&
    typeof manifest.files === "object" &&
    manifest.files !== null
  ) {
    return new Set(Object.keys(manifest.files));
  }
  throw new Error(`${managedSkillsManifest} has no files map`);
}

export function isPythonFile(filePath: string): boolean {
  const name = basename(filePath);
  return (
    pythonManifests.has(name) ||
    requirementsFile.test(filePath) ||
    pythonExtensions.some((extension) => name.endsWith(extension))
  );
}

function pythonFiles(root: string): PythonUsageViolation[] {
  const listed = git(root, ["ls-files", "-z"]);
  if (listed.status !== 0) {
    throw new Error(`git ls-files failed: ${listed.stderr}`);
  }
  return listed.stdout
    .split("\0")
    .filter((filePath) => filePath !== "" && isPythonFile(filePath))
    .map((filePath) => ({ filePath, text: "Python file" }));
}

function pythonCommands(root: string): PythonUsageViolation[] {
  const found = git(root, [
    "grep",
    "--no-color",
    "-n",
    "-I",
    "-z",
    "--column",
    "-E",
    pythonCommandPattern,
  ]);
  // git grep exits 1 when nothing matches.
  if (found.status === 1) return [];
  if (found.status !== 0) throw new Error(`git grep failed: ${found.stderr}`);
  return found.stdout
    .split("\n")
    .filter(Boolean)
    .map((record) => {
      const [filePath = "", line = "", column = "", ...text] =
        record.split("\0");
      return {
        column: Number(column),
        filePath,
        line: Number(line),
        text: text.join("\0").trim(),
      };
    });
}

export function scanPythonUsage(root: string): PythonUsageViolation[] {
  const managed = managedSkillFiles(root);
  return [...pythonFiles(root), ...pythonCommands(root)].filter(
    ({ filePath }) =>
      !pythonUsageExceptions.has(filePath) && !managed.has(filePath),
  );
}
