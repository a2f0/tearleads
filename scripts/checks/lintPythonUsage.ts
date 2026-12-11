import { checkArguments, requireGitRoot } from "../lib/checkRoot";
import { scanPythonUsage } from "./pythonUsage";

const violations = scanPythonUsage(requireGitRoot(checkArguments().root));

if (violations.length > 0) {
  console.error(
    "error python-usage: write tooling in TypeScript run by Bun or in shell. The repository carries no Python files, Python commands or code in scripts, workflows, or documentation, and no Python prerequisite (AGENTS.md, Script And Documentation Layout).",
  );
  for (const { column, filePath, line, text } of violations) {
    const location =
      line === undefined ? filePath : `${filePath}:${line}:${column}`;
    console.error(`  ${location} ${text}`);
  }
  process.exit(1);
}
