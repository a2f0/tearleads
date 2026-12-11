/**
 * Normalizes every docs/diagrams SVG to the conventions in
 * docs/diagrams/README.md: writes its <style> block from the site theme, sets
 * the root font stack, and names its ids after the file. With --check it
 * writes nothing and fails when a diagram is out of date or breaks a
 * convention it cannot repair.
 *
 *   bun run generate:diagrams   rewrite the diagrams
 *   bun run lint:diagrams       check them (part of check:fast)
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import {
  type DiagramStyleSources,
  docsDiagramProblems,
  loadDiagramStyleSources,
  normalizeDocsDiagram,
} from "./docsDiagramSource";

const websiteRoot = resolve(import.meta.dir, "..");
const repoRoot = resolve(websiteRoot, "../..");
const diagramsDir = resolve(repoRoot, "docs/diagrams");
const check = process.argv.includes("--check");

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

let sources: DiagramStyleSources;
try {
  sources = loadDiagramStyleSources(
    readFileSync(resolve(websiteRoot, "src/styles/tokens.css"), "utf8"),
    readFileSync(resolve(websiteRoot, "src/styles/docsDiagram.css"), "utf8"),
  );
} catch (error) {
  console.error(`error docs-diagrams: ${message(error)}`);
  process.exit(1);
}

const failures: string[] = [];
const stale: string[] = [];
const files = readdirSync(diagramsDir)
  .filter((name) => name.endsWith(".svg"))
  .sort();

for (const name of files) {
  const path = resolve(diagramsDir, name);
  const display = relative(repoRoot, path);
  const source = readFileSync(path, "utf8");
  let normalized: string;
  try {
    normalized = normalizeDocsDiagram(source, basename(name, ".svg"), sources);
  } catch (error) {
    failures.push(`  ${display}: ${message(error)}`);
    continue;
  }
  const problems = docsDiagramProblems(normalized, sources);
  for (const problem of problems) failures.push(`  ${display}: ${problem}`);
  // A diagram with problems keeps its source until they are fixed by hand.
  if (normalized === source || problems.length > 0) continue;
  if (check) {
    stale.push(`  ${display}`);
  } else {
    writeFileSync(path, normalized);
    console.log(`normalized ${display}`);
  }
}

if (stale.length > 0) {
  console.error(
    "error docs-diagrams: these diagrams do not match the site theme or naming conventions; run `bun run generate:diagrams`:",
  );
  console.error(stale.join("\n"));
}
if (failures.length > 0) {
  console.error(
    "error docs-diagrams: fix these by hand (see docs/diagrams/README.md):",
  );
  console.error(failures.join("\n"));
}
if (stale.length > 0 || failures.length > 0) process.exit(1);
console.log(
  `docs diagrams: ${files.length} ${check ? "match" : "follow"} the site theme`,
);
