import { afterEach, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeApiDatabase, routeApp } from "@tearleads/api/test-runtime";
import { continuityDocuments } from "@tearleads/app-domain/continuity";
import { loadContinuityAssets } from "@tearleads/app-domain/continuity/node";
import { runCli } from "./cli";
import {
  saveTestIdentity,
  serveCliTestApi,
  testContext,
} from "./cli.testUtils";
import { registerCliTestAccount } from "./registerCliAccount.testUtils";

let apiBaseUrl = "";
const requests: string[] = [];
const created: string[] = [];

beforeAll(async () => {
  await initializeApiDatabase();
  const server = serveCliTestApi((request) => {
    const { pathname } = new URL(request.url);
    requests.push(`${request.method} ${pathname}`);
    return routeApp.fetch(request);
  });
  apiBaseUrl = server.url.origin;
});

afterEach(() => {
  for (const directory of created.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("seed reruns from its store, and verify-seed reads from an empty device", async () => {
  const account = await registerCliTestAccount(apiBaseUrl);
  const dataDir = mkdtempSync(join(tmpdir(), "tearleads-cli-seed-store-"));
  created.push(dataDir);
  const { context, keyStore, output } = testContext({ apiBaseUrl, dataDir });
  await saveTestIdentity(keyStore, "production", account.seedPhrase);
  const run = async (...argv: string[]) => {
    output.stdout.length = 0;
    output.stderr.length = 0;
    const before = requests.length;
    const exitCode = await runCli(argv, context);
    return {
      exitCode,
      requests: requests.length - before,
      stderr: [...output.stderr],
      stdout: [...output.stdout],
    };
  };
  const stores = () => {
    const target = join(dataDir, "production");
    return existsSync(target) ? readdirSync(target) : [];
  };
  const { spec } = await loadContinuityAssets();
  const documents = continuityDocuments(spec);
  const attachments = documents.reduce(
    (sum, doc) => sum + doc.attachments.length,
    0,
  );
  const seeded = [
    `Synced ${documents.length} Continuity documents to your production account.`,
    "Seeded 8 folders with 2 notes, 15 files, and 2 calendars.",
  ];

  const cold = await run("seed");
  expect(cold).toMatchObject({ exitCode: 0, stderr: [], stdout: seeded });
  expect(stores()).toHaveLength(1);

  // The rerun finds the dataset in its store and has far less to ask for.
  const warm = await run("seed");
  expect(warm).toMatchObject({ exitCode: 0, stderr: [], stdout: seeded });
  expect(warm.requests).toBeLessThan(cold.requests / 2);

  // verify-seed proves a device with nothing saved can read it all back, so
  // it neither reads this store nor adds one.
  const verified = await run("verify-seed");
  expect(verified).toMatchObject({
    exitCode: 0,
    stderr: [],
  });
  expect(verified.stdout).toEqual([
    expect.stringMatching(
      new RegExp(
        `^Verified ${documents.length} documents, ${attachments} attachments and \\d+ plaintext bytes\\.$`,
        "u",
      ),
    ),
  ]);
  // An empty device asks for every document and attachment at least once. A
  // warm rerun is no yardstick: it also revisits the folders' documents,
  // which verify-seed does not read.
  expect(verified.requests).toBeGreaterThan(documents.length + attachments);
  expect(stores()).toHaveLength(1);

  // Each roster member signs in from its own empty device: the accounts the
  // owner's run creates leave no stores beside the owner's.
  const roster = await run("seed", "--roster", "--accept-terms");
  expect(roster.exitCode).toBe(0);
  const rosterMembers = new Set(
    (spec.groups ?? []).flatMap((group) => group.members),
  ).size;
  expect(roster.stdout).toContain(
    `Seeded ${rosterMembers} roster members in ${spec.groups?.length ?? 0} group.`,
  );
  expect(stores()).toHaveLength(1);

  // The seeded folders are listed from the store.
  const listed = await run("ls");
  expect(listed).toMatchObject({ exitCode: 0, stderr: [] });
  expect(listed.stdout.length).toBeGreaterThanOrEqual(6);
  expect(listed.requests).toBeLessThan(warm.requests);
}, 900_000);
