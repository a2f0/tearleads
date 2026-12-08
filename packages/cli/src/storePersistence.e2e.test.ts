import { afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeApiDatabase, routeApp } from "@tearleads/api/test-runtime";
import { runCli } from "./cli";
import { serveCliTestApi, testContext } from "./cli.testUtils";
import { whoami } from "./commands/account";
import { registerCliTestAccount } from "./registerCliAccount.testUtils";
import { withSession } from "./session";
import * as signingFingerprintModule from "./signingFingerprint";
import { acquireStoreLock } from "./storage/storageLock";
import { disabledTracer } from "./trace";

let apiBaseUrl = "";
// Every `method pathname` the API received, in order.
const requests: string[] = [];
const created: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "tearleads-cli-store-"));
  created.push(directory);
  return directory;
}

/** A signed-in CLI whose local data goes to a fresh directory. */
async function signedIn(options: { storeWaitMs?: number } = {}) {
  const account = await registerCliTestAccount(apiBaseUrl);
  const dataDir = temporaryDirectory();
  const cli = testContext({
    apiBaseUrl,
    dataDir,
    recoveryKey: account.seedPhrase,
    ...options,
  });
  expect(await runCli(["login"], cli.context)).toBe(0);
  cli.output.stdout.length = 0;
  /** Runs one command and returns what it printed. */
  const run = async (...argv: string[]) => {
    cli.output.stdout.length = 0;
    cli.output.stderr.length = 0;
    const exitCode = await runCli(argv, cli.context);
    return {
      exitCode,
      stderr: [...cli.output.stderr],
      stdout: [...cli.output.stdout],
    };
  };
  /** The store directories under the target, one per identity. */
  const stores = () => {
    const target = join(dataDir, "production");
    return existsSync(target)
      ? readdirSync(target).map((name) => join(target, name))
      : [];
  };
  return { account, context: cli.context, dataDir, run, stores };
}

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

test("signing in alone keeps no local data", async () => {
  const { stores } = await signedIn();
  expect(stores()).toEqual([]);
}, 60_000);

test("a command keeps the account's data in a private encrypted store", async () => {
  const { account, dataDir, run, stores } = await signedIn();

  const first = await run("ls");
  expect(first).toMatchObject({ exitCode: 0, stderr: [] });
  expect(first.stdout).toHaveLength(4);

  const [store] = stores();
  if (!store) throw new Error("expected a store");
  expect(stores()).toHaveLength(1);
  // Named for the signing fingerprint, and closed to everyone else.
  const whoami = await run("whoami");
  expect(whoami.stdout).toContain(
    `fingerprint   ${store.slice(store.lastIndexOf("/") + 1)}`,
  );
  for (const directory of [
    join(dataDir, "production"),
    store,
    join(store, "blobs"),
  ]) {
    expect(statSync(directory).mode & 0o777).toBe(0o700);
  }
  expect(statSync(join(store, "state.db")).mode & 0o777).toBe(0o600);
  // The command released the store and left no journal behind.
  expect(readdirSync(store).sort()).toEqual(["blobs", "state.db"]);

  const status = await run("storage", "status");
  expect(status.stdout[0]).toBe(store.slice(store.lastIndexOf("/") + 1));
  expect(status.stdout[1]).toMatch(/^ {2}database {2}\d/u);
  expect(status.stdout).toHaveLength(3);
  expect(account.userId).toBeTruthy();
}, 60_000);

test("a later run starts from the store and pulls less", async () => {
  const { run } = await signedIn();
  const pulls = async () => {
    const before = requests.length;
    const result = await run("ls");
    expect(result).toMatchObject({ exitCode: 0, stderr: [] });
    return { lines: result.stdout, requests: requests.slice(before) };
  };

  const cold = await pulls();
  const warm = await pulls();

  expect(warm.lines).toEqual(cold.lines);
  expect(warm.requests.length).toBeLessThan(cold.requests.length / 2);
}, 60_000);

test("a later run still shows what another device changed", async () => {
  const { run } = await signedIn();
  expect((await run("ls")).stdout).toHaveLength(4);

  // Another device: a run with no local data of its own adds a folder.
  const secrets = join(temporaryDirectory(), "secrets");
  mkdirSync(secrets);
  writeFileSync(join(secrets, "token"), "value");
  const restored = await run(
    "restore-matrix-secrets",
    secrets,
    "--name",
    "From another device",
    "--ephemeral",
  );
  expect(restored).toMatchObject({ exitCode: 0, stderr: [] });

  const after = await run("ls");
  expect(after).toMatchObject({ exitCode: 0, stderr: [] });
  expect(
    after.stdout.filter((line) => line.includes("From another device")),
  ).toHaveLength(1);
}, 120_000);

test("--ephemeral and a one-time key leave no local data", async () => {
  const { run, stores } = await signedIn();

  expect((await run("ls", "--ephemeral")).exitCode).toBe(0);
  expect((await run("whoami", "--key-stdin")).exitCode).toBe(0);
  expect(stores()).toEqual([]);

  expect((await run("login", "--ephemeral")).stderr).toEqual([
    "--ephemeral applies to commands that keep local data: whoami, orgs, ls, seed, backup, the import restore commands, and export-matrix-secrets.",
  ]);
}, 60_000);

test("a command against another origin keeps no local data", async () => {
  const { context, stores } = await signedIn();

  // The command line only allows --api-url with a one-time key. Signed in
  // with the saved key instead, the origin alone still keeps the target's
  // store out of it: what another API says must not mix into that store.
  await whoami({
    apiUrl: apiBaseUrl,
    context,
    organizationId: undefined,
    target: "production",
    tracer: disabledTracer,
  });

  expect(stores()).toEqual([]);
}, 60_000);

test("a session that fails before it signs in gives the store back", async () => {
  const { account, dataDir, run, stores } = await signedIn();

  // The store is open by the time the session is set up; a failure there
  // must not leave its lock held.
  await expect(
    withSession(
      {
        apiBaseUrl,
        recoveryKey: account.seedPhrase,
        registerShutdown: () => {
          throw new Error("no signal handlers here");
        },
        store: { dataDir, target: "production" },
      },
      async () => undefined,
    ),
  ).rejects.toThrow("no signal handlers here");

  const [store] = stores();
  if (!store) throw new Error("expected a store");
  expect(readdirSync(store).sort()).toEqual(["blobs", "state.db"]);
  expect((await run("whoami")).exitCode).toBe(0);
}, 60_000);

test("a store that cannot be read stops the command and says what to do", async () => {
  const { run, stores } = await signedIn();
  expect((await run("ls")).exitCode).toBe(0);
  const [store] = stores();
  if (!store) throw new Error("expected a store");
  const databaseFile = join(store, "state.db");
  const damaged = Buffer.alloc(statSync(databaseFile).size, "damaged ");
  writeFileSync(databaseFile, damaged);

  const refused = await run("ls");
  expect(refused.exitCode).toBe(1);
  expect(refused.stdout).toEqual([]);
  expect(refused.stderr).toEqual([
    `The local data in ${databaseFile} cannot be read with this recovery key: the file is damaged, or was written with another key. To continue, run \`tearleads storage clear --env production\` to remove the local data (the next command pulls everything again), or pass --ephemeral to run this command without local data.`,
  ]);
  // Nothing was replaced: the file is as it was found.
  expect(
    Buffer.from(await Bun.file(databaseFile).bytes()).equals(damaged),
  ).toBe(true);

  // Both ways out work.
  expect((await run("ls", "--ephemeral")).stdout).toHaveLength(4);
  expect((await run("storage", "clear")).exitCode).toBe(0);
  expect((await run("ls")).stdout).toHaveLength(4);
}, 120_000);

test("a second command waits for the first, then gives up with a way out", async () => {
  const { run, stores } = await signedIn({ storeWaitMs: 300 });
  expect((await run("whoami")).exitCode).toBe(0);
  const [store] = stores();
  if (!store) throw new Error("expected a store");
  const lock = await acquireStoreLock(join(store, "lock"));

  try {
    const busy = await run("whoami");
    expect(busy.exitCode).toBe(1);
    expect(busy.stderr).toEqual([
      `Waiting for another tearleads command (process ${process.pid}) to finish with this account's local data...`,
      expect.stringMatching(
        /^Another tearleads command \(process \d+ on .+\) is using this account's local data\. Wait for it to finish, then try again\. Or pass --ephemeral to run this command without local data\.$/u,
      ),
    ]);
    expect((await run("whoami", "--ephemeral")).exitCode).toBe(0);
  } finally {
    lock.release();
  }
  expect((await run("whoami")).exitCode).toBe(0);
}, 60_000);

test("logout removes the store with the key", async () => {
  const { account, run, stores } = await signedIn();
  expect((await run("ls")).exitCode).toBe(0);
  expect(stores()).toHaveLength(1);

  const prefix = account.signingFingerprint.slice(0, 12);
  expect((await run("logout")).stdout).toEqual([
    `Removed the production recovery key for ${prefix} from the Keychain.`,
    `Removed the production local data of identity ${prefix}.`,
  ]);
  expect(stores()).toEqual([]);
}, 60_000);

test("a persistent-store session reuses one derived identity and wipes keys on exit", async () => {
  const { account, dataDir } = await signedIn();
  const originalDeriveIdentity = signingFingerprintModule.deriveIdentity;
  let derived: signingFingerprintModule.DerivedIdentity | undefined;
  const deriveSpy = spyOn(
    signingFingerprintModule,
    "deriveIdentity",
  ).mockImplementation(async (recoveryKey) => {
    derived = await originalDeriveIdentity(recoveryKey);
    return derived;
  });

  try {
    await withSession(
      {
        apiBaseUrl,
        expectedSigningFingerprint: account.signingFingerprint,
        recoveryKey: account.seedPhrase,
        store: { dataDir, target: "production" },
      },
      async ({ sdk }) => {
        expect(sdk.identity.signingFingerprint).toBe(
          account.signingFingerprint,
        );
        expect(sdk.identity.rootIdentity?.signingFingerprint).toBe(
          account.signingFingerprint,
        );
        // Same key-pair objects prove the SDK did not re-derive from the phrase.
        expect(sdk.identity.signingKeyPair).toBe(
          derived?.signingKeyPair ?? null,
        );
        expect(sdk.identity.encapsulationKeyPair).toBe(
          derived?.encapsulationKeyPair ?? null,
        );
        expect(
          derived?.signingKeyPair.signingPrivateKey.some((b) => b !== 0),
        ).toBe(true);
        expect(
          derived?.encapsulationKeyPair.secretKey.some((b) => b !== 0),
        ).toBe(true);
      },
    );
    expect(deriveSpy).toHaveBeenCalledTimes(1);
    expect(
      derived?.signingKeyPair.signingPrivateKey.every((b) => b === 0),
    ).toBe(true);
    expect(derived?.encapsulationKeyPair.secretKey.every((b) => b === 0)).toBe(
      true,
    );
  } finally {
    deriveSpy.mockRestore();
  }
}, 60_000);
