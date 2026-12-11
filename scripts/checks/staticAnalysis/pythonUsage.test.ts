import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { checkRoot } from "../../lib/checkRoot";
import {
  isPythonFile,
  pythonUsageExceptions,
  scanPythonUsage,
} from "../pythonUsage";
import { fixture } from "./fixture.testUtils";

const repoRoot = resolve(import.meta.dir, "../../..");
const linter = resolve(import.meta.dir, "../lintPythonUsage.ts");

function lintFixture(files: Record<string, string>, untracked = {}) {
  const repo = fixture();
  try {
    for (const [path, content] of Object.entries(files)) {
      repo.write(path, content);
    }
    repo.git("add", ".");
    for (const [path, content] of Object.entries(untracked)) {
      repo.write(path, String(content));
    }
    const result = Bun.spawnSync(
      [process.execPath, linter, "--check-root", repo.cwd],
      { cwd: repo.cwd, env: repo.env, stdout: "pipe", stderr: "pipe" },
    );
    return {
      code: result.exitCode,
      output: result.stdout.toString() + result.stderr.toString(),
    };
  } finally {
    rmSync(repo.cwd, { recursive: true, force: true });
  }
}

test("the repository carries no Python", () => {
  // checkRoot drops a hook's GIT_* variables so Git reads this checkout.
  expect(scanPythonUsage(checkRoot(repoRoot))).toEqual([]);
});

test("every Python exception still names a tracked file", () => {
  const tracked = new Set(
    execFileSync("git", ["ls-files", "-z"], {
      cwd: repoRoot,
      encoding: "utf8",
      env: Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
      ),
    }).split("\0"),
  );
  for (const path of pythonUsageExceptions.keys()) {
    expect(tracked.has(path), `Remove stale exception: ${path}`).toBe(true);
  }
});

test("Python files and project manifests are recognized by name", () => {
  for (const path of [
    "tools/wait.py",
    "stubs/types.pyi",
    "notebooks/a.ipynb",
    "pyproject.toml",
    "tools/requirements.txt",
    ".python-version",
  ]) {
    expect(isPythonFile(path), path).toBe(true);
  }
  for (const path of ["setup.pyc.md", "copy.txt", "python/README.md"]) {
    expect(isPythonFile(path), path).toBe(false);
  }
});

test("tracked Python files, commands, and setup fail the check", () => {
  const result = lintFixture({
    "tools/wait.py": "print('ready')\n",
    "pyproject.toml": "[project]\n",
    "tools/run": "#!/usr/bin/env python3\nprint(1)\n",
    "tools/check.sh":
      "#!/bin/sh\nlatest=$(curl -s \"$URL\" | python3 -c 'import json')\npython3 - \"$A\" <<'PY'\nPY\n",
    ".github/workflows/ci.yml":
      "steps:\n  - uses: actions/setup-python@v5\n  - run: pip install requests\n",
    "docs/runbook.md":
      "```python\nprint(1)\n```\n\nRun `/usr/bin/python3.12.1 x`.\n",
    ".claude/skills/local/SKILL.md": "```python\nprint(1)\n```\n",
  });

  expect(result.code).toBe(1);
  expect(result.output).toContain("error python-usage:");
  for (const location of [
    "tools/wait.py Python file",
    "pyproject.toml Python file",
    "tools/run:1:",
    "tools/check.sh:2:",
    "tools/check.sh:3:",
    ".github/workflows/ci.yml:2:",
    ".github/workflows/ci.yml:3:",
    "docs/runbook.md:1:",
    "docs/runbook.md:5:",
    ".claude/skills/local/SKILL.md:1:",
  ]) {
    expect(result.output).toContain(location);
  }
});

test("prose, identifiers, untracked files, and managed skills pass", () => {
  const managedSkill = ".claude/skills/patterns/SKILL.md";
  const result = lintFixture(
    {
      "docs/notes.md":
        "Vectors were computed with Python hashlib.\nSee python.org, a pythonic style, and setup.py.\n",
      "ansible/hosts.yml": "ansible_python_interpreter: auto\n",
      ".gitignore": "freeline.py\n__pycache__/\n",
      [managedSkill]: "```python\nprint(1)\n```\n",
      ".agent-tool-skills.json": JSON.stringify({
        files: { [managedSkill]: "hash" },
      }),
    },
    { "scratch/local.py": "print(1)\n" },
  );

  expect(result.output).toBe("");
  expect(result.code).toBe(0);
});
