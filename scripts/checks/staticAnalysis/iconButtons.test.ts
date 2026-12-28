import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { withTypeScript } from "../../lib/typescriptApi";
import { collectIconButtonViolations, scanIconButtons } from "../iconButtons";

const linter = resolve(import.meta.dir, "../lintIconButtons.ts");
const repoRoot = resolve(import.meta.dir, "../../..");

async function problemsIn(jsx: string): Promise<string[]> {
  const violations = await withTypeScript((api) =>
    collectIconButtonViolations(
      api,
      "View.tsx",
      `export const View = () => ${jsx};\n`,
    ),
  );
  return violations.map((violation) => violation.problem);
}

test("every icon-only button in the app takes the shared size", async () => {
  expect(await withTypeScript((api) => scanIconButtons(api, repoRoot))).toEqual(
    [],
  );
});

test.each([
  ["a plain button", "<button><XIcon /></button>"],
  [
    "the app's button",
    '<MiniAppButton className="x"><XIcon /></MiniAppButton>',
  ],
  ["a link", '<a href="/"><XIcon /></a>'],
  ["an inline svg", "<button><svg><title>Close</title></svg></button>"],
  ["an icon in a wrapper", "<button><span><XIcon /></span></button>"],
  ["either of two icons", "<button>{on ? <AIcon /> : <BIcon />}</button>"],
  ["an optional icon", "<button>{on && <AIcon />}{null}</button>"],
  [
    "a class that only resembles it",
    '<button className="mini-icon-button"><XIcon /></button>',
  ],
])("%s that draws only an icon needs the class", async (_name, jsx) => {
  expect(await problemsIn(jsx)).toEqual(["missing-class"]);
});

test.each([
  ["text", '<button className="icon-button">+</button>'],
  ["an entity", '<button className="icon-button">&times;</button>'],
  ["a string", '<button className="icon-button">{"▶"}</button>'],
])("a character drawn as %s is not an icon", async (_name, jsx) => {
  expect(await problemsIn(jsx)).toEqual(["symbol"]);
});

test.each([
  ["the class", '<button className="icon-button x"><XIcon /></button>'],
  [
    "the class among others",
    '<button className={classNames("icon-button", on && "x")}><XIcon /></button>',
  ],
  ["a label", "<button><XIcon /> Close</button>"],
  ["a label from code", "<button><XIcon />{label}</button>"],
  ["unknown content", "<button>{children}</button>"],
  ["words", "<button>Aa</button>"],
  ["no content", "<button />"],
  ["another element", "<div><XIcon /></div>"],
])("a button with %s passes", async (_name, jsx) => {
  expect(await problemsIn(jsx)).toEqual([]);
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
