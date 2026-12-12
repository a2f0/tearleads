import { beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeApiDatabase, routeApp } from "@tearleads/api/test-runtime";
import { PROVISIONED_SYSTEM_CONTAINER_SPECS } from "@tearleads/app-domain/provisionedSystemContainers";
import {
  LEGAL_DOCUMENT_URLS,
  LEGAL_TERMS_VERSION,
} from "@tearleads/client-sdk";
import { createIdentitySeedPhrase } from "@tearleads/crypto";
import { runCli } from "./cli";
import {
  serveCliTestApi,
  signInTestDevice,
  testContext,
} from "./cli.testUtils";
import { cliDeviceDescriptor } from "./cliDeviceDescriptor";
import { loadFolderTree } from "./folderTree";
import { LEGAL_TERMS_REQUIRED_MESSAGE } from "./legalTerms";
import { registerCliTestAccount } from "./registerCliAccount.testUtils";
import { withSession } from "./session";

let apiBaseUrl = "";

beforeAll(async () => {
  await initializeApiDatabase();
  const server = serveCliTestApi((request) => routeApp.fetch(request));
  apiBaseUrl = server.url.origin;
});

/** The sessions the key's account holds, counted from one more sign-in. */
function openSessions(seedPhrase: string): Promise<number> {
  return signInTestDevice(
    apiBaseUrl,
    seedPhrase,
    async (sdk) => (await sdk.session.listSessions()).length - 1,
  );
}

const LEGAL_TERMS_NOTICE = [
  `Creating an account means agreeing to the Tearleads Privacy Policy and Terms of Service (effective ${LEGAL_TERMS_VERSION}):`,
  `  ${LEGAL_DOCUMENT_URLS.privacyPolicy}`,
  `  ${LEGAL_DOCUMENT_URLS.termsOfService}`,
];

test("register creates the key's account once and saves the key", async () => {
  const seedPhrase = createIdentitySeedPhrase();
  const { context, keyStore, output } = testContext({
    answer: " YES ",
    apiBaseUrl,
    recoveryKey: seedPhrase,
  });

  expect(await runCli(["register"], context)).toBe(0);
  expect(output.stderr).toEqual(LEGAL_TERMS_NOTICE);
  expect(output.questions).toEqual(["Type yes to agree: "]);
  const [registered, saved] = output.stdout;
  expect(registered).toMatch(/^Registered [0-9a-f-]{36} on production\.$/u);
  expect(saved).toMatch(
    /^Saved identity [0-9a-f]{12} in the Keychain as the active production identity\.$/u,
  );
  expect([...keyStore.items.values()]).toEqual([seedPhrase]);
  expect(keyStore.indexes.has("production")).toBe(true);
  const userId = registered?.split(" ")[1];

  output.stdout.length = 0;
  expect(await runCli(["whoami"], context)).toBe(0);
  expect(output.stdout).toContain(`user          ${userId}`);

  output.stdout.length = 0;
  output.stderr.length = 0;
  const repeat = await runCli(["register"], context);
  // An existing account creates nothing, so there is nothing to agree to.
  expect(output.stderr).toEqual([]);
  expect(output.questions).toHaveLength(1);
  expect(repeat).toBe(0);
  expect(output.stdout[0]).toBe(
    `This recovery key already has an account on production: ${userId}.`,
  );
  // Registration, whoami, and the repeat each revoked what they opened.
  expect(await openSessions(seedPhrase)).toBe(0);
}, 60_000);

// #3288: an account the CLI registered had no Trash. The app treats Trash as
// born with the organization and never creates it at sign-in, so it polled
// the root lane for it on every load.
test("register provisions the organization's system containers as an app install does", async () => {
  const { organizationId, rootContainerId, seedPhrase } =
    await registerCliTestAccount(apiBaseUrl);
  const nodes = await withSession(
    { apiBaseUrl, recoveryKey: seedPhrase },
    async (session) => (await loadFolderTree(session)).nodes,
  );
  const provisioned = nodes.filter(
    (node) =>
      node.parentId === rootContainerId &&
      node.organizationId === organizationId &&
      PROVISIONED_SYSTEM_CONTAINER_SPECS.some(
        (spec) => spec.name === node.name && spec.icon === node.icon,
      ),
  );
  expect(provisioned.map((node) => node.name)).toEqual(
    PROVISIONED_SYSTEM_CONTAINER_SPECS.map((spec) => spec.name),
  );
  expect(provisioned.every((node) => node.systemSlot != null)).toBe(true);
}, 60_000);

test("register --api-url uses that API and keeps the key out of the Keychain", async () => {
  const seedPhrase = createIdentitySeedPhrase();
  const { context, keyStore, output } = testContext({
    recoveryKey: seedPhrase,
  });
  const targetless = {
    ...context,
    apiBaseUrl: () => {
      throw new Error("--api-url must replace the target's API");
    },
  };

  expect(
    await runCli(
      [
        "register",
        "--key-stdin",
        "--accept-terms",
        "--api-url",
        `${apiBaseUrl}/`,
      ],
      targetless,
    ),
  ).toBe(0);
  expect(output.stderr).toEqual([
    ...LEGAL_TERMS_NOTICE,
    "Agreed with --accept-terms.",
  ]);
  expect(output.stdout).toHaveLength(1);
  expect(output.stdout[0]).toEndWith(` on ${apiBaseUrl}.`);
  expect(keyStore.items.size).toBe(0);
  expect(await openSessions(seedPhrase)).toBe(0);
}, 60_000);

// A command run with --key-stdin starts from an empty database, so each one
// joins the device chain as a new install. Each says it is the command line,
// so the app's Devices list does not show it as an unknown device.
test("every install the command line adds to the device chain says what it is", async () => {
  const seedPhrase = createIdentitySeedPhrase();
  const keyStdin = ["--key-stdin", "--api-url", apiBaseUrl];
  for (const command of [["register", "--accept-terms"], ["whoami"]]) {
    const { context } = testContext({ recoveryKey: seedPhrase });
    expect(await runCli([...command, ...keyStdin], context)).toBe(0);
  }

  const devices = await signInTestDevice(apiBaseUrl, seedPhrase, (sdk) =>
    sdk.devices.list(),
  );
  const added = devices.filter((device) => !device.isThisInstall);
  // Registration's install, the sign-in that reads its account, and whoami's.
  expect(added).toHaveLength(3);
  for (const device of added) {
    expect(device.descriptor).toEqual(cliDeviceDescriptor());
  }
}, 60_000);

test("register creates no account without agreement to the legal terms", async () => {
  const seedPhrase = createIdentitySeedPhrase();
  // No terminal to ask (stdin carries the key), and a terminal answer of no.
  for (const options of [{}, { answer: "no" }]) {
    const { context, keyStore, output } = testContext({
      apiBaseUrl,
      recoveryKey: seedPhrase,
      ...options,
    });
    expect(await runCli(["register"], context)).toBe(1);
    expect(output.stderr).toEqual([
      ...LEGAL_TERMS_NOTICE,
      LEGAL_TERMS_REQUIRED_MESSAGE,
    ]);
    expect(output.stdout).toEqual([]);
    expect(keyStore.items.size).toBe(0);
  }
  // Nothing was created: agreeing now registers the key for the first time.
  const { context, output } = testContext({
    apiBaseUrl,
    recoveryKey: seedPhrase,
  });
  expect(await runCli(["register", "--accept-terms"], context)).toBe(0);
  expect(output.stdout[0]).toMatch(/^Registered /u);
  expect(await openSessions(seedPhrase)).toBe(0);
}, 60_000);

test("every command that signs in uses the --api-url API", async () => {
  const unknown = createIdentitySeedPhrase();
  // An empty folder reads cleanly, so the restore reaches its sign-in.
  const secrets = await mkdtemp(join(tmpdir(), "tearleads-api-url-"));
  const commands = [
    ["whoami"],
    ["orgs"],
    ["ls"],
    ["seed"],
    ["verify-seed"],
    ["restore-matrix-secrets", secrets],
  ];
  try {
    for (const command of commands) {
      const { context, output } = testContext({ recoveryKey: unknown });
      const targetless = {
        ...context,
        apiBaseUrl: () => {
          throw new Error("--api-url must replace the target's API");
        },
      };
      // The API on --api-url answers, and refuses a key it has no account for.
      expect(
        await runCli(
          [...command, "--key-stdin", "--api-url", apiBaseUrl.toUpperCase()],
          targetless,
        ),
      ).toBe(1);
      expect(output.stderr).toEqual([
        "The API refused to sign in with this recovery key. Check that the account exists on this target.",
      ]);
    }
  } finally {
    await rm(secrets, { force: true, recursive: true });
  }
}, 60_000);
