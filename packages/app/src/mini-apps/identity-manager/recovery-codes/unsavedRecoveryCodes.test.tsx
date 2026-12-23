import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { Tearleads, TwoFactorStatus } from "@tearleads/client-sdk";
import * as engineWorkflows from "@tearleads/client-sdk/engine-workflows";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
} from "@tearleads/crypto";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { createDeferred } from "../../../../test/helpers/deferred";
import {
  cleanupIdentityManagerTestEnvironment,
  createIdentityManagerHostConfig,
  IdentityManagerTestRuntime,
  TestWebSocket,
} from "../../../../test/helpers/identityManagerTestRuntime";
import "../../../../test/helpers/msw/server";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import * as engineClientHook from "../../../providers/engine/useIdentityEngineClient";
import { IdentityManager } from "../IdentityManager";
import { getOrCreateRecoveryCodesStore } from "./useUnsavedRecoveryCodes";

const FIRST_CODE = "aaaaa-bbbbb";
const NEW_CODE = "eeeee-fffff";
const CODE_LIST = { name: "Recovery codes" };
const SIGN_IN_GATE = "Log in to manage two-factor authentication.";

const originalWebSocket = globalThis.WebSocket;
const restorers: Array<() => void> = [];

beforeEach(() => Reflect.set(globalThis, "WebSocket", TestWebSocket));
afterEach(async () => {
  for (const restore of restorers.splice(0)) restore();
  await cleanupIdentityManagerTestEnvironment();
  Reflect.set(globalThis, "WebSocket", originalWebSocket);
}, MOCK_SERVER_RESET_TIMEOUT_MS);

/** Answers the two-factor requests in place of the server. */
function serveTwoFactor(enabled: boolean) {
  const status = (on: boolean): TwoFactorStatus => ({
    enabled: on,
    recoveryCodesRemaining: on ? 10 : 0,
    requiredByOrganizationIds: [],
    sessionVerified: on,
  });
  let current = status(enabled);
  const readStatus = async () => current;
  const engineStatus = spyOn(
    engineWorkflows,
    "getEngineTwoFactorStatus",
  ).mockImplementation(readStatus);
  const setup = spyOn(
    engineWorkflows,
    "beginEngineTwoFactorSetup",
  ).mockResolvedValue({
    setup: { otpauthUri: "otpauth://totp/Tearleads:abc", secret: "ABCDEFGH" },
    setupChallenge: "challenge",
  });
  const enable = spyOn(
    engineWorkflows,
    "enableEngineTwoFactor",
  ).mockImplementation(async () => {
    current = status(true);
    return [FIRST_CODE];
  });
  const regenerate = spyOn(
    engineWorkflows,
    "regenerateEngineTwoFactorRecoveryCodes",
  ).mockResolvedValue([NEW_CODE]);
  for (const spy of [enable, engineStatus, regenerate, setup]) {
    restorers.push(() => spy.mockRestore());
  }
  return { enable, status: readStatus };
}

const newIdentity = () => ({
  encapsulationKeyPair: generateKemSeedAndKeyPair(),
  signingKeyPair: generateSigningSeedAndKeyPair(),
});

async function openTwoFactor(enabled = false) {
  const server = serveTwoFactor(enabled);
  const hostConfig = createIdentityManagerHostConfig();
  const ref: { current: Tearleads | null } = { current: null };
  const surface = (open: boolean) => (
    <IdentityManagerTestRuntime
      hostConfig={hostConfig}
      onTearleadsReady={(ready) => {
        ref.current = ready;
      }}
    >
      {open && <IdentityManager />}
    </IdentityManagerTestRuntime>
  );
  const view = render(surface(true));
  await waitFor(() => expect(ref.current).toBeTruthy());
  const sdk = ref.current;
  if (!sdk) throw new Error("Expected the SDK after render.");
  // The panel asks the SDK itself while no engine is open.
  spyOn(sdk.twoFactor, "status").mockImplementation(server.status);
  const keys = newIdentity();
  await act(() => sdk.identity.setKeyPairs(keys));
  const signIn = (authToken = "tok") =>
    act(async () =>
      sdk.session.setContext({
        authToken,
        isAuthenticated: true,
        userId: "user-1",
      }),
    );
  const signOut = () =>
    act(async () =>
      sdk.session.setContext({ authToken: null, isAuthenticated: false }),
    );
  await signIn();
  const openSection = (name: string) =>
    fireEvent.click(view.getByRole("button", { name }));
  openSection("Two-Factor");
  return { ...server, keys, openSection, sdk, signIn, signOut, surface, view };
}

type Opened = Awaited<ReturnType<typeof openTwoFactor>>;

async function turnOn({ view }: Opened) {
  fireEvent.click(await view.findByRole("button", { name: "Set up" }));
  fireEvent.change(await view.findByPlaceholderText("123456"), {
    target: { value: "123456" },
  });
  fireEvent.click(view.getByRole("button", { name: "Turn on" }));
}

async function replaceCodes({ view }: Opened) {
  fireEvent.click(
    await view.findByRole("button", { name: "New recovery codes" }),
  );
  fireEvent.change(await view.findByPlaceholderText("123456"), {
    target: { value: "123456" },
  });
  fireEvent.click(view.getByRole("button", { name: "Replace recovery codes" }));
}

for (const [title, enabled, issue, code] of [
  ["turning two-factor on", false, turnOn, FIRST_CODE],
  ["replacing the recovery codes", true, replaceCodes, NEW_CODE],
] as const) {
  test(`codes from ${title} stay through a sign-out until they are saved`, async () => {
    const opened = await openTwoFactor(enabled);
    const { signOut, view } = opened;
    await issue(opened);
    expect((await view.findByRole("list", CODE_LIST)).textContent).toBe(code);

    await signOut();
    expect(view.getByRole("list", CODE_LIST).textContent).toBe(code);
    expect(view.queryByText(SIGN_IN_GATE)).toBeNull();

    fireEvent.click(view.getByRole("button", { name: "I saved them" }));
    expect(view.queryByText(code)).toBeNull();
    expect(view.getByText(SIGN_IN_GATE)).toBeTruthy();
  });
}

test("codes that arrive after the sign-out are shown", async () => {
  const answer = createDeferred<string[]>();
  const opened = await openTwoFactor();
  const { enable } = opened;
  enable.mockReturnValue(answer.promise);
  const { signOut, view } = opened;
  await turnOn(opened);
  await waitFor(() => expect(enable).toHaveBeenCalled());

  await signOut();
  expect(view.getByText(SIGN_IN_GATE)).toBeTruthy();
  await act(async () => answer.resolve([FIRST_CODE]));
  expect(view.getByRole("list", CODE_LIST).textContent).toBe(FIRST_CODE);
});

test("codes that arrive after the panel reloaded are shown", async () => {
  const answer = createDeferred<string[]>();
  const opened = await openTwoFactor();
  const { enable, surface, view } = opened;
  enable.mockReturnValue(answer.promise);
  await turnOn(opened);
  await waitFor(() => expect(enable).toHaveBeenCalled());

  // Losing the engine makes the panel load again, which outdates its request.
  using engine = spyOn(engineClientHook, "useIdentityEngineClient");
  engine.mockReturnValue(null);
  view.rerender(surface(true));
  expect(await view.findByRole("button", { name: "Set up" })).toBeTruthy();
  await act(async () => answer.resolve([FIRST_CODE]));
  expect(view.getByRole("list", CODE_LIST).textContent).toBe(FIRST_CODE);
});

test("codes stay through a new sign-in and a closed window", async () => {
  const opened = await openTwoFactor();
  const { openSection, signIn, signOut, surface, view } = opened;
  await turnOn(opened);
  await view.findByRole("list", CODE_LIST);

  await signOut();
  await signIn("tok-2");
  expect(view.getByRole("list", CODE_LIST).textContent).toBe(FIRST_CODE);

  view.rerender(surface(false));
  expect(view.queryByText(FIRST_CODE)).toBeNull();
  view.rerender(surface(true));
  openSection("Two-Factor");
  expect(view.getByRole("list", CODE_LIST).textContent).toBe(FIRST_CODE);

  // Held in memory only.
  for (const storage of [localStorage, sessionStorage]) {
    expect(JSON.stringify({ ...storage })).not.toContain(FIRST_CODE);
  }
  expect(location.href).not.toContain(FIRST_CODE);

  fireEvent.click(view.getByRole("button", { name: "I saved them" }));
  expect(await view.findByText("Recovery codes left")).toBeTruthy();
  expect(view.queryByText(FIRST_CODE)).toBeNull();
});

/** What the lock action and an identity switch do to the SDK's identity. */
const NO_KEYS = { encapsulationKeyPair: null, signingKeyPair: null };
const identityChanges: ReadonlyArray<
  readonly [string, (sdk: Tearleads) => unknown]
> = [
  ["locked", (sdk) => sdk.identity.setKeyPairs(NO_KEYS)],
  ["destroyed", (sdk) => sdk.identity.destroy()],
  ["switched", (sdk) => sdk.identity.setKeyPairs(newIdentity())],
];

for (const [title, change] of identityChanges) {
  for (const open of [true, false]) {
    const place = open ? "shown" : "waiting in a closed window";
    test(`codes ${place} are gone for good once the identity is ${title}`, async () => {
      const opened = await openTwoFactor();
      const { keys, openSection, sdk, surface, view } = opened;
      await turnOn(opened);
      await view.findByRole("list", CODE_LIST);
      if (!open) view.rerender(surface(false));

      await act(async () => {
        await change(sdk);
      });
      expect(view.queryByText(FIRST_CODE)).toBeNull();
      expect(getOrCreateRecoveryCodesStore(sdk).snapshot.status).toBe("none");

      // The same identity coming back does not bring them back.
      await act(() => sdk.identity.setKeyPairs(keys));
      if (!open) {
        view.rerender(surface(true));
        openSection("Two-Factor");
      }
      expect(view.queryByRole("list", CODE_LIST)).toBeNull();
    });
  }
}

test("codes that arrive after the identity was locked are dropped", async () => {
  const answer = createDeferred<string[]>();
  const opened = await openTwoFactor();
  const { enable } = opened;
  enable.mockReturnValue(answer.promise);
  const { sdk, view } = opened;
  await turnOn(opened);
  await waitFor(() => expect(enable).toHaveBeenCalled());

  await act(() => sdk.identity.setKeyPairs(NO_KEYS));
  await act(async () => answer.resolve([FIRST_CODE]));
  expect(view.queryByRole("list", CODE_LIST)).toBeNull();
  expect(getOrCreateRecoveryCodesStore(sdk).snapshot.status).toBe("none");
});

test("a late answer to an older request never replaces newer codes", async () => {
  const opened = await openTwoFactor();
  const store = getOrCreateRecoveryCodesStore(opened.sdk);
  const older = createDeferred<string[]>();
  const olderIssue = store.issue(() => older.promise);
  await store.issue(async () => [NEW_CODE]);
  const beforeOff = createDeferred<string[]>();
  older.resolve([FIRST_CODE]);
  await olderIssue;
  expect(store.snapshot).toMatchObject({ recoveryCodes: [NEW_CODE] });

  // Turning two-factor off voids the codes, those still on their way too.
  const lateIssue = store.issue(() => beforeOff.promise);
  await store.turnOff(async () => {});
  expect(store.snapshot.status).toBe("none");
  beforeOff.resolve([FIRST_CODE]);
  await lateIssue;
  expect(store.snapshot.status).toBe("none");
});

test("a refused request keeps the codes that are waiting", async () => {
  const { sdk } = await openTwoFactor();
  const store = getOrCreateRecoveryCodesStore(sdk);
  await store.issue(async () => [FIRST_CODE]);
  const refused = async () => {
    throw new Error("refused");
  };
  await expect(store.issue(refused)).rejects.toThrow("refused");
  await expect(store.turnOff(refused)).rejects.toThrow("refused");
  expect(store.snapshot).toMatchObject({ recoveryCodes: [FIRST_CODE] });
});
