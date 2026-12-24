import { checkArguments } from "../lib/checkRoot";
import { withTypeScript } from "../lib/typescriptApi";
import {
  canonicalOrderingRoots,
  scanCanonicalOrdering,
} from "./canonicalOrdering";

const { root } = checkArguments();
const violations = await withTypeScript((api) =>
  scanCanonicalOrdering(api, root),
);

if (violations.length > 0) {
  console.error(
    `error canonical-ordering: hash-adjacent code (${canonicalOrderingRoots.join(", ")}) must sort with code-unit order (compareCanonicalStrings), not localeCompare without a locale or Intl.Collator.`,
  );
  for (const violation of violations) {
    console.error(
      `  ${violation.filePath}:${violation.line}:${violation.column} ${violation.text}`,
    );
  }
  process.exit(1);
}
