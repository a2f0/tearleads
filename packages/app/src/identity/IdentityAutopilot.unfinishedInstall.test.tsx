import { afterEach, expect, spyOn, test } from "bun:test";
import * as engineWorkflows from "@tearleads/client-sdk/engine-workflows";
import { fireEvent, waitFor, within } from "@testing-library/react";
import {
  interact,
  openIdentityManagerForPane,
} from "../../test/helpers/dual-pane/dualPaneCore";
import { createPaneCustomContact } from "../../test/helpers/dual-pane/dualPaneRecoveryKit";
import {
  answerAccountNamePrompt,
  chooseNewIdentity,
  confirmRecoveryKeyBackup,
} from "../../test/helpers/identity/accountNamePrompt";
import {
  enterPhrase,
  expectNotes,
  type Install,
  installConfig,
  logOut,
  signedIn,
  storedDevice,
  TIMEOUT,
  writeNote,
} from "../../test/helpers/identity/removedInstallKit";
import {
  closeUnfinishedInstall,
  goOffline,
  holdSystemBootstrap,
  loseSession,
  serverContents,
  useFaultyApi,
  vaultContacts,
} from "../../test/helpers/identity/unfinishedInstallKit";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../test/helpers/msw/server";
import {
  renderLifecyclePane,
  waitForLifecycleQuiet,
  waitForLifecycleSettled,
} from "../../test/helpers/pane/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
} from "../../test/helpers/pane/paneTestUtils";
import * as systemBootstrapRun from "../providers/system-bootstrap/systemBootstrapRun";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

const LONG = PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 3;
type Closed = Awaited<ReturnType<typeof closeUnfinishedInstall>>;

/** Opens the closed install again, or sets it up anew with its phrase. */
async function reopen(closed: Closed, withPhrase: boolean): Promise<Install> {
  loseSession({ andIdentity: withPhrase });
  const install = renderLifecyclePane(closed.config);
  if (withPhrase) await enterPhrase(install, closed.seedPhrase);
  return install;
}

/**
 * Both installs hold the same one Contacts folder with the same contacts, all
 * of them on the server, which got no other folder.
 */
async function expectOneAccount(
  install: Install,
  { created, onServer }: Closed,
  titles: readonly string[] = ["Bob"],
): Promise<void> {
  await waitForLifecycleQuiet();
  const here = await vaultContacts(install.engineClient());
  expect(here.folders).toHaveLength(1);
  expect(here.contacts.map(({ title }) => title)).toEqual([...titles]);
  const { documents, folders } = await serverContents();
  expect(folders).toEqual(onServer.folders);
  for (const { documentId } of here.contacts) {
    expect(documents).toContain(documentId ?? "none");
  }
  await waitFor(
    async () =>
      expect(await vaultContacts(created.engineClient())).toEqual(here),
    TIMEOUT,
  );
}

for (const [why, how] of [
  ["withholdsDocuments", "a restart"],
  ["withholdsDocuments", "its recovery phrase"],
  ["refusesDevices", "its recovery phrase"],
  ["finished", "a restart"],
] as const) {
  test(
    `an install that lost its session signs in by itself, and once, after ${how} (${why})`,
    async () => {
      const faults = useFaultyApi();
      const closed = await closeUnfinishedInstall(faults, why);
      faults.signIns = 0;
      const install = await reopen(closed, how !== "a restart");
      await waitFor(() => expect(signedIn(install)).toBe(true), TIMEOUT);
      await expectOneAccount(install, closed);
      expect(faults.signIns).toBe(1);
      const device = await storedDevice(install);
      expect(device?.status).toBe("enrolled");
      // It stays the device that it was, if it was one.
      if (closed.deviceId) expect(device?.deviceId).toBe(closed.deviceId);
    },
    LONG,
  );
}

/**
 * Answers what account the database names once the test says so. Until then a
 * read waits, or fails.
 */
function holdAccountBinding(until: "waits" | "fails" = "waits") {
  const answer = Promise.withResolvers<void>();
  let isAnswered = false;
  const read = engineWorkflows.readEngineBoundUserId;
  const reads = spyOn(
    engineWorkflows,
    "readEngineBoundUserId",
  ).mockImplementation(async (...question) => {
    if (until === "fails" && !isAnswered)
      throw new Error("The database cannot be read.");
    await answer.promise;
    return read(...question);
  });
  return {
    answer: () => {
      isAnswered = true;
      answer.resolve();
    },
    reads,
    stop: () => {
      answer.resolve();
      reads.mockRestore();
    },
  };
}

test(
  "an install closed before its first downloads signs in once its database can be read",
  async () => {
    const faults = useFaultyApi();
    const closed = await closeUnfinishedInstall(faults, "withholdsDocuments");
    const binding = holdAccountBinding("fails");
    try {
      faults.signIns = 0;
      const install = await reopen(closed, true);
      await waitFor(
        () => expect(binding.reads.mock.calls.length).toBeGreaterThan(2),
        TIMEOUT,
      );
      expect(faults.signIns).toBe(0);
      binding.answer();
      await waitFor(() => expect(signedIn(install)).toBe(true), TIMEOUT);
      await expectOneAccount(install, closed);
      expect(faults.signIns).toBe(1);
    } finally {
      binding.stop();
    }
  },
  LONG,
);

for (const ending of ["ends", "fails"] as const) {
  test(
    `a bootstrap that began before the sign-in and ${ending} after it makes no second Contacts folder`,
    async () => {
      const faults = useFaultyApi();
      const closed = await closeUnfinishedInstall(
        faults,
        // Signed out, this one makes a Contacts folder of its own.
        ending === "ends" ? "refusesDevices" : "withholdsDocuments",
      );
      const binding = holdAccountBinding();
      const began = Promise.withResolvers<void>();
      const signedInAtLast = Promise.withResolvers<void>();
      const run = systemBootstrapRun.runSystemBootstrap;
      const runs = spyOn(
        systemBootstrapRun,
        "runSystemBootstrap",
      ).mockImplementation(async (input) => {
        // The account's other install is signed in throughout.
        if (!input.appData.auth.isAuthenticated) {
          began.resolve();
          await signedInAtLast.promise;
          if (ending === "fails") throw new Error("The bootstrap failed.");
        }
        return run(input);
      });
      try {
        faults.signIns = 0;
        const install = await reopen(closed, true);
        await began.promise;
        expect(faults.signIns).toBe(0);
        binding.answer();
        await waitFor(() => expect(signedIn(install)).toBe(true), TIMEOUT);
        signedInAtLast.resolve();
        await expectOneAccount(install, closed);
        expect(faults.signIns).toBe(1);
      } finally {
        signedInAtLast.resolve();
        binding.stop();
        runs.mockRestore();
      }
    },
    LONG,
  );
}

async function clickSignIn(install: Install, name: string): Promise<void> {
  const window = await openIdentityManagerForPane(install.pane);
  const button = await within(window).findByRole("button", { name }, TIMEOUT);
  await interact(() => {
    fireEvent.click(button);
  });
  await waitFor(() => expect(signedIn(install)).toBe(true), TIMEOUT);
}

async function runWhileOffline(
  fn: (goOnline: () => Promise<void>) => Promise<void>,
): Promise<void> {
  const restore = goOffline();
  let restored = false;
  const goOnline = async () => {
    if (restored) return;
    restored = true;
    await restore();
  };
  try {
    await fn(goOnline);
  } finally {
    await goOnline();
  }
}

for (const withPhrase of [false, true]) {
  test(
    `an install closed before its first downloads says why it cannot sign in ${withPhrase ? "with its phrase" : "after a restart"}, and offers a button`,
    async () => {
      const closed = await closeUnfinishedInstall(
        useFaultyApi(),
        "withholdsDocuments",
      );
      await runWhileOffline(async (goOnline) => {
        const install = await reopen(closed, withPhrase);
        const window = await openIdentityManagerForPane(install.pane);
        await within(window).findByText(/no network connection/u, {}, TIMEOUT);
        within(window).getByRole("button", { name: "Login" });
        expect(install.pane.textContent).not.toContain("Signing you in");
        const note = "Written before the sign-in";
        // Explorer has no folder to write into after a mere restart.
        if (withPhrase) await writeNote(install, note);
        await goOnline();
        await clickSignIn(install, "Login");
        await expectOneAccount(install, closed);
        if (withPhrase) {
          await expectNotes(closed.created, [note]);
          await expectOneAccount(install, closed);
        }
      });
    },
    LONG,
  );
}

test(
  "a contact made on an install that was never added goes into the account's one Contacts folder",
  async () => {
    const closed = await closeUnfinishedInstall(
      useFaultyApi(),
      "refusesDevices",
    );
    await runWhileOffline(async (goOnline) => {
      const install = await reopen(closed, true);
      await openIdentityManagerForPane(install.pane);
      await within(install.pane).findByText(
        /no keys for your account/u,
        {},
        TIMEOUT,
      );
      const ann = { firstName: "Ann", lastName: "Friend", nickname: "Ann" };
      await createPaneCustomContact(install.pane, ann);
      await waitForLifecycleSettled();
      await goOnline();
      await clickSignIn(install, "Add This Device");
      await expectOneAccount(install, closed, ["Ann", "Bob"]);
    });
  },
  LONG,
);

for (const why of ["withholdsDocuments", "finished"] as const) {
  test(
    `an install that was signed out by hand stays so after a restart (${why})`,
    async () => {
      const faults = useFaultyApi();
      const closed = await closeUnfinishedInstall(faults, why, logOut);
      faults.signIns = 0;
      const install = renderLifecyclePane(closed.config);
      const window = await openIdentityManagerForPane(install.pane);
      await within(window).findByRole("button", { name: "Login" }, TIMEOUT);
      await waitForLifecycleQuiet();
      expect(signedIn(install)).toBe(false);
      expect(faults.signIns).toBe(0);
    },
    LONG,
  );
}

for (const last of ["its bootstrap", "its database's answer"] as const) {
  test(
    `a new identity registers only after ${last}, if that comes last`,
    async () => {
      useFaultyApi();
      const bootstrap = holdSystemBootstrap();
      const binding = holdAccountBinding();
      // Its request follows only once the new account's keys are made.
      const register = spyOn(engineWorkflows, "registerViaEngine");
      try {
        const install = renderLifecyclePane(installConfig("created", false));
        await chooseNewIdentity(install.pane);
        await answerAccountNamePrompt(install.pane);
        await confirmRecoveryKeyBackup(install.pane);
        await waitFor(
          () => expect(bootstrap.watch.status).toBe("ready"),
          TIMEOUT,
        );
        if (last === "its bootstrap") binding.answer();
        else await bootstrap.release();
        await waitForLifecycleQuiet();
        expect(binding.reads).toHaveBeenCalled();
        expect(register).not.toHaveBeenCalled();
        expect(bootstrap.watch.runs).toBe(0);

        binding.answer();
        await bootstrap.release();
        await waitFor(() => expect(signedIn(install)).toBe(true), TIMEOUT);
        expect(register).toHaveBeenCalledTimes(1);
      } finally {
        register.mockRestore();
        binding.stop();
        bootstrap.stop();
      }
    },
    LONG,
  );
}
