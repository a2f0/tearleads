import { checkArguments, requireGitRoot } from "../lib/checkRoot";
import { postgresTestScript, scanPostgresTests } from "./postgresTests";

const { missing, unlisted } = scanPostgresTests(
  requireGitRoot(checkArguments().root),
);

if (unlisted.length > 0) {
  console.error(
    `error postgres-tests: ${postgresTestScript} does not run these tests, and they skip themselves everywhere else. Add each file there.`,
  );
  for (const path of unlisted) console.error(`  ${path}`);
}
if (missing.length > 0) {
  console.error(
    `error postgres-tests: ${postgresTestScript} names files that do not exist. Correct or remove each name.`,
  );
  for (const path of missing) console.error(`  ${path}`);
}
if (unlisted.length + missing.length > 0) process.exit(1);
