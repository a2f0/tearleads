import { expect, test } from "bun:test";
import { repositoryFiles } from "../docLinks";
import {
  declarationLines,
  relinkSymbols,
  type SourceReader,
  symbolLinkIssues,
} from "../docSymbolLinks";

function sources(files: Record<string, string>) {
  const repo = repositoryFiles("/", ["docs/x.md", ...Object.keys(files)]);
  const read: SourceReader = (path) => files[path] ?? "";
  return { repo, read };
}

const { repo, read } = sources({
  "src/a.ts": [
    "export interface Kept {",
    "  clock: number;",
    "}",
    "function helper() {",
    "  const Nested = 1;",
    "}",
    'export type { Listed } from "./b";',
    "",
  ].join("\n"),
  "src/b.ts": "export class Moved {}\nexport interface Listed {}\n",
  "src/c.ts": "export const Twice = 1;\n",
  "src/d.ts": "export const Twice = 2;\n",
  // A barrel re-exporting a name does not make its new home ambiguous.
  "src/index.ts": 'export { Moved } from "./b";\n',
  "src/notes.md": "# Moved\n",
  "src/moved.ts": "export {};\n",
});

const document = [
  "[`Kept`](../src/a.ts) [`Kept(x, y)`](../src/a.ts#L1) [`Listed`](../src/a.ts)",
  "[`a`](../src/a.ts) [`a.ts`](../src/a.ts) [`runtime.clock`](../src/a.ts) [`Moved(a).b()`](../src/a.ts)",
  "![`Moved`](../src/a.ts) [`Moved`](../src/notes.md) ``[`Moved`](../src/a.ts)``",
  "[`Moved`](../src/a.ts) [`Nested`](../src/a.ts) [`Twice`](../src/a.ts)",
  "[`Kept`](../src/a.ts#L3-L4)",
  "[`Moved`](https://github.com/a2f0/tearleads/blob/main/src/a.ts#L2)",
  "[`Moved`](<../src/a.ts> 'Title')",
  "[`moved()`](../src/moved.ts) [`Listed`](../src/a.ts#L7)",
  "",
].join("\n");

test("symbol links must name a declaration of their target", () => {
  expect(
    symbolLinkIssues(repo, "docs/x.md", document, read).map(
      ({ line, column, reason }) => `${line}:${column} ${reason}`,
    ),
  ).toEqual([
    "4:11 `Moved` is not declared at the top level of src/a.ts; src/b.ts declares it; `--fix` relinks it",
    "4:35 `Nested` is not declared at the top level of src/a.ts; no tracked source declares it",
    "4:58 `Twice` is not declared at the top level of src/a.ts; 2 tracked sources declare it",
    "5:10 `Kept` is declared in src/a.ts on line 1, outside #L3-L4",
    "6:11 `Moved` is not declared at the top level of src/a.ts; src/b.ts declares it; `--fix` relinks it",
    "7:11 `Moved` is not declared at the top level of src/a.ts; src/b.ts declares it; `--fix` relinks it",
    // Call text names the function even where the file shares its name.
    "8:13 `moved` is not declared at the top level of src/moved.ts; no tracked source declares it",
  ]);
});

test("--fix relinks a declaration only to the one source declaring it", () => {
  const fixed = relinkSymbols(repo, "docs/x.md", document, read);
  expect(fixed.split("\n").slice(3, 7)).toEqual([
    "[`Moved`](../src/b.ts) [`Nested`](../src/a.ts) [`Twice`](../src/a.ts)",
    "[`Kept`](../src/a.ts#L3-L4)",
    "[`Moved`](https://github.com/a2f0/tearleads/blob/main/src/b.ts)",
    "[`Moved`](<../src/b.ts> 'Title')",
  ]);
  expect(fixed.split("\n").slice(0, 3)).toEqual(
    document.split("\n").slice(0, 3),
  );
  expect(relinkSymbols(repo, "docs/x.md", fixed, read)).toBe(fixed);
  expect(symbolLinkIssues(repo, "docs/x.md", fixed, read)).toHaveLength(4);
});

test("declarations are found at the top level in each declaring form", () => {
  const source = [
    "export default abstract class Foo {}",
    "export async function* Foo() {}",
    "declare const Foo: number;",
    "export const enum Foo {}",
    "export {",
    "  Bar,",
    "  Foo,",
    '} from "./x";',
    "constFoo();",
    "export const Foo2 = 1;",
    "  export const Foo = 1;",
    "// const Foo = 1;",
    "let $Foo = 1;",
    "export { Foo as Baz, Bar as Foo /* , Foo */ };",
    'const pattern = "packages/*/src";',
    "export type { Qux, // Foo",
    "  Quux as Foo };",
    "",
  ].join("\n");
  // An export list counts on the line naming the export, not `name as other`.
  expect(declarationLines(source, "Foo")).toEqual([1, 2, 3, 4, 7, 14, 17]);
  expect(declarationLines(source, "Foo", false)).toEqual([1, 2, 3, 4]);
  expect(declarationLines(source, "Baz")).toEqual([14]);
  expect(declarationLines(source, "$Foo")).toEqual([13]);
  expect(declarationLines(source, "Missing")).toEqual([]);
});
