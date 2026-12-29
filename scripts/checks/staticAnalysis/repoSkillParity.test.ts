import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

const root = resolve(import.meta.dir, "../../..");
const harnesses = [".agents", ".claude"] as const;

function skillNames(harness: string): string[] {
  return readdirSync(`${root}/${harness}/skills`, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function skillFiles(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(directory, resolve(entry.parentPath, entry.name)))
    .sort();
}

function managedSkillNames(): Set<string> {
  const ownership = JSON.parse(
    readFileSync(`${root}/.agent-tool-skills.json`, "utf8"),
  ) as { files: Record<string, string> };
  const names = new Set<string>();
  for (const path of Object.keys(ownership.files)) {
    const match = /^\.(?:agents|claude)\/skills\/([^/]+)\//.exec(path);
    if (match?.[1]) names.add(match[1]);
  }
  return names;
}

function parseSkillFrontmatter(path: string): {
  name?: unknown;
  description?: unknown;
} {
  const content = readFileSync(path, "utf8");
  const match = /^---\n([\s\S]*?)\n---\n/.exec(content);
  if (!match?.[1]) {
    throw new Error(`Missing YAML frontmatter in ${path}`);
  }
  const parsed = Bun.YAML.parse(match[1]);
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`Frontmatter in ${path} must parse as a YAML mapping`);
  }
  return parsed as { name?: unknown; description?: unknown };
}

test("every skill directory exists in both .agents/skills and .claude/skills", () => {
  expect(skillNames(".agents")).toEqual(skillNames(".claude"));
});

test("every repo-owned skill matches byte-for-byte between .agents/skills and .claude/skills", () => {
  const managed = managedSkillNames();
  const repoOwned = skillNames(".agents").filter((name) => !managed.has(name));
  expect(repoOwned.length).toBeGreaterThan(0);

  for (const skill of repoOwned) {
    const [first, ...rest] = harnesses.map(
      (harness) => `${root}/${harness}/skills/${skill}`,
    );
    if (!first) throw new Error("No harness directories configured");
    const files = skillFiles(first);
    expect(files.length, skill).toBeGreaterThan(0);
    for (const copy of rest) {
      expect(skillFiles(copy), skill).toEqual(files);
      for (const file of files) {
        const expected = readFileSync(`${first}/${file}`);
        const actual = readFileSync(`${copy}/${file}`);
        expect(actual.equals(expected), `${skill}/${file}`).toBe(true);
      }
    }
  }
});

test("every repo-owned SKILL.md has valid YAML frontmatter with name and description", () => {
  const managed = managedSkillNames();
  const repoOwned = skillNames(".claude").filter((name) => !managed.has(name));
  expect(repoOwned.length).toBeGreaterThan(0);

  for (const skill of repoOwned) {
    const path = `${root}/.claude/skills/${skill}/SKILL.md`;
    const frontmatter = parseSkillFrontmatter(path);
    expect(frontmatter.name, skill).toBe(skill);
    expect(typeof frontmatter.description, skill).toBe("string");
    expect(
      (frontmatter.description as string).trim().length,
      skill,
    ).toBeGreaterThan(0);
  }
});
