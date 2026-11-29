import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { type PlanHost, type PlanQuery, runPlanCommand } from "./command";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

const tupleValues =
  "with targets(container_id, manifest_hash) as (\n  values ($1, $2), ($3, $4)\n)\nselect * from targets";
const commented =
  'select "id" from "groups"\n  -- direct membership only\n  where "organization_id" = $1';

function captureLines(statements: readonly string[]): string {
  return statements
    .map((sql) => `${JSON.stringify({ label: "test-1", sql, params: 1 })}\n`)
    .join("");
}

async function fakeHost(capture: string) {
  const root = await mkdtemp(resolve(tmpdir(), "plan-command-"));
  directories.push(root);
  const capturePath = resolve(root, "capture.jsonl");
  await writeFile(capturePath, capture);
  const explained: PlanQuery[] = [];
  const printed: string[] = [];
  const host: PlanHost = {
    reportDirectory: resolve(root, "reports"),
    env: { DATABASE_URL: "postgres://tester@localhost:5432/plans_probe" },
    explain: async (_databaseUrl, queries) => {
      explained.push(...queries);
      return queries.map((query) => ({
        sql: query.sql,
        count: query.count,
        status: "planned",
        nodeTypes: ["Index Scan"],
        warnings: [],
      }));
    },
    print: (text) => printed.push(text),
  };
  return { host, root, capturePath, explained, printed };
}

test("explains the raw statement, not its normalized text", async () => {
  const { host, root, capturePath, explained, printed } = await fakeHost(
    captureLines([
      tupleValues,
      tupleValues,
      commented,
      'insert into "groups" ("id") values ($1)',
    ]),
  );

  expect(await runPlanCommand(["--capture", capturePath], host)).toBe(0);

  expect(explained).toEqual([
    {
      sql: "with targets(container_id, manifest_hash) as ( values ($n, …), ($n, …) ) select * from targets",
      count: 2,
      sample: tupleValues,
    },
    {
      sql: 'select "id" from "groups" -- direct membership only where "organization_id" = $1',
      count: 1,
      sample: commented,
    },
  ]);
  expect(printed.join("\n")).toContain("2 planned, 0 skipped");
  const reports = await readdir(resolve(root, "reports"));
  expect(reports.filter((name) => name.endsWith(".json"))).toHaveLength(1);
});

test("refuses a missing capture and a database that is not local", async () => {
  const { host, root } = await fakeHost("");
  await expect(
    runPlanCommand(["--capture", resolve(root, "absent.jsonl")], host),
  ).rejects.toThrow(/There is no capture/);
  await expect(
    runPlanCommand(["--capture", resolve(root, "capture.jsonl")], {
      ...host,
      env: { DATABASE_URL: "postgres://tester@db.example.com:5432/plans" },
    }),
  ).rejects.toThrow();
});
