import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { withTypeScript } from "../../lib/typescriptApi";
import { iconButtonRule, scanIconButtons } from "../iconButtons";
import { scanSource } from "../sourceScan";

const linter = resolve(import.meta.dir, "../lintIconButtons.ts");
const repoRoot = resolve(import.meta.dir, "../../..");

test("every icon-only button in the app takes the shared size", async () => {
  expect(await withTypeScript((api) => scanIconButtons(api, repoRoot))).toEqual(
    [],
  );
});

const MISSING = ["missing-class"];
const SYMBOL = ["symbol"];

test("only a button that draws nothing but an icon needs the class", async () => {
  const cases: [string, string[]][] = [
    ["<button><XIcon /></button>", MISSING],
    ['<MiniAppButton className="x"><XIcon /></MiniAppButton>', MISSING],
    ['<a href="/"><XIcon /></a>', MISSING],
    ["<button><svg><title>Close</title></svg></button>", MISSING],
    ["<button><span><XIcon /></span></button>", MISSING],
    ["<button>{on ? <AIcon /> : <BIcon />}</button>", MISSING],
    ["<button>{on && <AIcon />}{null}</button>", MISSING],
    ['<button className="mini-icon-button"><XIcon /></button>', MISSING],
    // A character is not an icon, with or without the class.
    ['<button className="icon-button">+</button>', SYMBOL],
    ['<button className="icon-button">&times;</button>', SYMBOL],
    ['<button className="icon-button">{"▶"}</button>', SYMBOL],
    ['<button className="icon-button x"><XIcon /></button>', []],
    [`<button className={\`icon-button \${x}\`}><XIcon /></button>`, []],
    [`<button className={\`\${x} icon-button\`}><XIcon /></button>`, []],
    ['<button className={classNames("icon-button", x)}><XIcon /></button>', []],
    ["<button><XIcon /> Close</button>", []],
    ["<button><XIcon />{label}</button>", []],
    ["<button>{children}</button>", []],
    ["<button>Aa</button>", []],
    ["<button />", []],
    ["<div><XIcon /></div>", []],
  ];
  const found = await withTypeScript((api) =>
    Promise.all(
      cases.map(async ([jsx]) => {
        const source = `export const View = () => ${jsx};\n`;
        const all = await scanSource(api, "View.tsx", source, iconButtonRule);
        const problems: string[] = all.map(({ problem }) => problem);
        return [jsx, problems] satisfies [string, string[]];
      }),
    ),
  );
  expect(found).toEqual(cases);
});

test("the check names the button and ignores tests", () => {
  const cwd = mkdtempSync(join(tmpdir(), "tearleads-icon-buttons-"));
  const source = "export const View = () => <button><XIcon /></button>;\n";
  try {
    mkdirSync(join(cwd, "packages/app/src/views"), { recursive: true });
    writeFileSync(join(cwd, "packages/app/src/views/View.tsx"), source);
    writeFileSync(join(cwd, "packages/app/src/views/View.test.tsx"), source);
    const result = Bun.spawnSync(
      [process.execPath, linter, "--check-root", cwd],
      { cwd, stderr: "pipe", stdout: "pipe" },
    );
    const output = result.stderr.toString();
    expect(result.exitCode).toBe(1);
    expect(output).toContain("error icon-buttons");
    expect(output).toContain("packages/app/src/views/View.tsx:1:27 draws only");
    expect(output).not.toContain("View.test.tsx");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
