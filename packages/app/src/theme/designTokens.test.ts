import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

const packages = join(import.meta.dir, "../../..");

/** The source files that match `pattern`, without comments and without tests. */
function sources(pattern: string): (readonly [file: string, text: string])[] {
  return [...new Glob(pattern).scanSync(packages)]
    .filter((file) => !file.includes(".test."))
    .map((file) => [
      file,
      readFileSync(join(packages, file), "utf8").replace(
        /\/\*[\s\S]*?\*\//gu,
        "",
      ),
    ]);
}

/** Every custom property that a match of `pattern` names in `text`. */
function names(text: string, pattern: RegExp): string[] {
  return [...text.matchAll(pattern)].map((match) => match[1] ?? "");
}

// A misspelled token is valid CSS. The rule falls back or is dropped, and the
// control can end up drawing white on white.
test("every token that the app's styles read is declared", () => {
  const sheets = sources("{app,ui}/src/**/*.css");
  const declared = new Set(
    [...sheets, ...sources("windowing/src/**/*.css")]
      // Not the modifier of a class, as in `.button--danger:hover`.
      .flatMap(([, css]) => names(css, /(?<![\w-])(--[\w-]+)\s*:/gu))
      // A component can set a token: `{ "--token": … }` or `style["--token"] = …`.
      .concat(
        sources("{app,windowing}/src/**/*.{ts,tsx}").flatMap(([, code]) =>
          names(code, /["'](--[\w-]+)["'](?:\]\s*=|:)/gu),
        ),
      ),
  );

  const undeclared = sheets.flatMap(([file, css]) =>
    names(css, /var\(\s*(--[\w-]+)/gu)
      .filter((name) => !declared.has(name))
      .map((name) => `${file}: ${name}`),
  );

  expect(undeclared).toEqual([]);
});
