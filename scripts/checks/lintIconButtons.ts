import { checkArguments } from "../lib/checkRoot";
import { withTypeScript } from "../lib/typescriptApi";
import { iconButtonClass, scanIconButtons } from "./iconButtons";

const { root } = checkArguments();
const violations = await withTypeScript((api) => scanIconButtons(api, root));

const PROBLEMS = {
  "missing-class": `draws only an icon but has no "${iconButtonClass}" class`,
  symbol: "draws a character as its icon; use one from themedIcons",
} as const;

if (violations.length > 0) {
  console.error(
    `error icon-buttons: every icon-only button is one size. Give it the "${iconButtonClass}" class (packages/ui/src/styles.icon-button.css) and set no size of its own; see "Icon-only buttons" in docs/ui-design-system.md.`,
  );
  for (const { column, filePath, line, problem } of violations) {
    console.error(`  ${filePath}:${line}:${column} ${PROBLEMS[problem]}`);
  }
  process.exit(1);
}
