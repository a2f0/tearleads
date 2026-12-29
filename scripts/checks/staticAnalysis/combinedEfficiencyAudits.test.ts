import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../../..");
const guidePath = "docs/developer/audits/combined-efficiency-audits.md";
const skills = ["database-efficiency-audit", "protocol-efficiency-audit"];
const harnesses = [".claude", ".agents"];
const linkedFiles = [
  "SKILL.md",
  "references/batching.md",
  "references/issue-template.md",
];

function guideLinks(path: string): string[] {
  const content = readFileSync(path, "utf8");
  return [
    ...content.matchAll(/\]\(([^)]+combined-efficiency-audits[^)]*)\)/g),
  ].map((match) => match[1] ?? "");
}

for (const harness of harnesses) {
  for (const skill of skills) {
    test(`${harness}/${skill} links the combined-run guide`, () => {
      const directory = `${root}/${harness}/skills/${skill}`;
      for (const file of linkedFiles) {
        const path = `${directory}/${file}`;
        const links = guideLinks(path);
        expect(links.length).toBeGreaterThan(0);
        for (const link of links) {
          expect(resolve(path, "..", link.split("#")[0] ?? "")).toBe(
            `${root}/${guidePath}`,
          );
        }
      }
      const text = readFileSync(`${directory}/SKILL.md`, "utf8");
      const start = text.indexOf("## Arguments");
      const argumentsSection = text.slice(
        start,
        text.indexOf("\n## ", start + 1),
      );
      expect(argumentsSection).toContain("`draft-only`");
      expect(argumentsSection).toContain("`reconcile <other-audit-directory>`");
    });
  }
}

test("the combined-run guide defines the drafts both skills write", () => {
  const guide = readFileSync(`${root}/${guidePath}`, "utf8");
  for (const name of [
    "issue.md",
    "issue-title.txt",
    "proposals.json",
    "leads-for-other-audit.md",
    "cross-audit.md",
  ]) {
    expect(guide).toContain(`\`${name}\``);
  }
  for (const heading of [
    "## Hand-off rule",
    "## Draft mode",
    "## Reconciliation batch",
    "## One unified issue",
  ]) {
    expect(guide).toContain(`\n${heading}\n`);
  }
});
