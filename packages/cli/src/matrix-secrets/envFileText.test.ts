import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnvFileText } from "@tearleads/client-sdk";
import { envFileLine } from "./envFileText";

// Each needs a different form, and each is read the same by both readers.
const WRITABLE: readonly [string, string][] = [
  ["", "VALUE="],
  ["abc123", "VALUE=abc123"],
  ["postgres://u:p@h:5432/db?ssl=1", "VALUE='postgres://u:p@h:5432/db?ssl=1'"],
  ["a=b,c+d%e@f", "VALUE=a=b,c+d%e@f"],
  ["s3cret Ω", "VALUE='s3cret Ω'"],
  ["  padded\t", "VALUE='  padded\t'"],
  ["~/home", "VALUE='~/home'"],
  ["$HOME `id` \\n *", "VALUE='$HOME `id` \\n *'"],
  ['"quoted"', `VALUE='"quoted"'`],
  ["'quoted'", `VALUE="'quoted'"`],
  ["it's #1!", `VALUE="it's #1!"`],
  ["'", `VALUE="'"`],
];

const unquotable = (key: string) =>
  `the value of ${key} holds a ' and also one of " $ \` \\, which no .env line quotes alike for a shell and the app`;

// Bash alone, with no variable of this process's to leak into the probe.
const { PATH = "" } = process.env;
let base: string;

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "env-file-text-"));
});

afterAll(async () => {
  await rm(base, { force: true, recursive: true });
});

/** What bash holds after sourcing the line, as the release scripts do. */
async function sourced(line: string): Promise<string> {
  const file = join(base, "probe.env");
  await writeFile(file, `${line}\n`);
  const result = spawnSync(
    "bash",
    ["-c", 'set -a; source "$1"; printf %s "$VALUE"', "probe", file],
    { encoding: "utf8", env: { PATH } },
  );
  expect(result.stderr).toBe("");
  return result.stdout;
}

describe("envFileLine", () => {
  test.each(WRITABLE)(
    "writes %j so both a shell and the app read it back",
    async (value, expected) => {
      const written = envFileLine({ key: "VALUE", value });
      expect(written).toEqual({ line: expected });
      expect(parseEnvFileText(expected)).toEqual([{ key: "VALUE", value }]);
      expect(await sourced(expected)).toBe(value);
    },
  );

  test.each([
    ["1BAD", "x", '"1BAD" is not a variable name'],
    ["BAD-NAME", "x", '"BAD-NAME" is not a variable name'],
    ["", "orphan", "a variable has a value but no name"],
    ["TWO", "line\nbreak", "the value of TWO spans lines or holds a NUL"],
    ["RETURN", "a\rb", "the value of RETURN spans lines or holds a NUL"],
    ["NUL", "a\0b", "the value of NUL spans lines or holds a NUL"],
    ["DOLLAR", "it's $5", unquotable("DOLLAR")],
    ["TICK", "it's `id`", unquotable("TICK")],
    ["SLASH", "it's a\\b", unquotable("SLASH")],
    ["MIXED", `it's "$HOME"`, unquotable("MIXED")],
  ])("refuses %j = %j", (key, value, problem) => {
    expect(envFileLine({ key, value })).toEqual({ problem });
  });
});
