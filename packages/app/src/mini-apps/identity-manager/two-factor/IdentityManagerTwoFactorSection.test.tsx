import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import type { TwoFactorStatus } from "@tearleads/client-sdk";
import { readRecordField } from "@tearleads/client-sdk/engine-workflows";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  createWorkflowTransportHarness,
  makeBaseSyncStatus,
} from "../../../../test/helpers/engineIntegrationHarness";
import * as IdentityEngineClient from "../../../providers/engine/useIdentityEngineClient";
import * as TearleadsProvider from "../../../providers/sdk/TearleadsProvider";
import { IdentityManagerTwoFactorSection } from "./IdentityManagerTwoFactorSection";
import { type TwoFactorPanel, useTwoFactorPanel } from "./useTwoFactorPanel";

afterEach(cleanup);

type Model = Parameters<typeof IdentityManagerTwoFactorSection>[0]["model"];
const SIGNED_IN = {
  canManageSessions: true,
  identity: { signingKeyPair: {} },
} as unknown as Model;
const SIGNED_IN_SEEDLESS = {
  canManageSessions: true,
  identity: { signingKeyPair: null },
} as unknown as Model;

function createFakeTwoFactorEngine(
  initial: TwoFactorStatus,
  options?: {
    readonly enableFailure?: {
      readonly error: string;
      readonly errorCode: string;
      readonly status: number;
    };
  },
) {
  let current = initial;
  const calls: string[] = [];
  const harness = createWorkflowTransportHarness({
    onCommand: (command) => {
      if (command.method === "syncNow") {
        return { kind: "syncStatus", status: makeBaseSyncStatus() };
      }
      throw new Error(`Unexpected command ${command.method}`);
    },
    onWorkflow: (_kind, operation, input) => {
      if (operation === "twoFactorStatus") {
        return {
          data: {
            enabled: current.enabled,
            recoveryCodesRemaining: current.recoveryCodesRemaining,
            requiredByOrganizationIds: [...current.requiredByOrganizationIds],
            sessionVerified: current.sessionVerified,
          },
          ok: true,
        };
      }
      if (operation === "twoFactorSetup") {
        calls.push("setup");
        return {
          data: { setupChallenge: "chal-1" },
          ok: true,
          sensitiveData: {
            otpauthUri: "otpauth://totp/Tearleads:abc",
            secret: "ABCDEFGH",
          },
        };
      }
      if (operation === "twoFactorEnable") {
        const code = String(readRecordField(input, "totpCode") ?? "");
        const remember = Boolean(readRecordField(input, "rememberDevice"));
        calls.push(`enable:${code}:${String(remember)}`);
        if (options?.enableFailure) {
          return { ...options.enableFailure, ok: false };
        }
        current = {
          enabled: true,
          recoveryCodesRemaining: 2,
          requiredByOrganizationIds: [],
          sessionVerified: true,
        };
        return {
          data: {},
          ok: true,
          sensitiveData: {
            recoveryCodes: ["aaaaa-bbbbb", "ccccc-ddddd"],
          },
        };
      }
      return { data: {}, ok: true };
    },
  });
  return { calls, client: harness.client };
}

function mockTwoFactorDependencies(
  engineClient: ReturnType<typeof createFakeTwoFactorEngine>["client"] | null,
  model: Model = SIGNED_IN,
  legacyTwoFactorCalls: string[] = [],
) {
  const signingPublicKey = new Uint8Array(32).fill(2);
  const signingFingerprint = createHash("sha256")
    .update(signingPublicKey)
    .digest("hex");
  const identitySnapshot = {
    encapsulationKeyPair:
      model === SIGNED_IN_SEEDLESS
        ? null
        : {
            publicKey: new Uint8Array(32).fill(3),
            secretKey: new Uint8Array(32).fill(4),
          },
    signingFingerprint,
    signingKeyPair:
      model === SIGNED_IN_SEEDLESS
        ? null
        : {
            signingPrivateKey: new Uint8Array(32).fill(1),
            signingPublicKey,
          },
  };
  const sdkSpy = spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
    identity: {
      ...identitySnapshot,
      snapshot: identitySnapshot,
      subscribe: () => () => {},
    },
    session: { captureSignIn: () => () => true, setContext: () => {} },
    twoFactor: {
      beginSetup: async () => {
        legacyTwoFactorCalls.push("legacy:setup");
        throw new Error("Legacy twoFactor.beginSetup must not be called");
      },
      disable: async () => {
        legacyTwoFactorCalls.push("legacy:disable");
        throw new Error("Legacy twoFactor.disable must not be called");
      },
      enable: async () => {
        legacyTwoFactorCalls.push("legacy:enable");
        throw new Error("Legacy twoFactor.enable must not be called");
      },
      regenerateRecoveryCodes: async () => {
        legacyTwoFactorCalls.push("legacy:regenerate");
        throw new Error("Legacy twoFactor.regenerate must not be called");
      },
      status: async () => {
        legacyTwoFactorCalls.push("legacy:status");
        throw new Error("Legacy twoFactor.status must not be called");
      },
    },
  } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>);
  const engineSpy = spyOn(
    IdentityEngineClient,
    "useIdentityEngineClient",
  ).mockReturnValue(engineClient);
  return () => {
    engineSpy.mockRestore();
    sdkSpy.mockRestore();
  };
}

function renderSection(
  engineClient: ReturnType<typeof createFakeTwoFactorEngine>["client"] | null,
  model: Model = SIGNED_IN,
  legacyTwoFactorCalls: string[] = [],
) {
  const restore = mockTwoFactorDependencies(
    engineClient,
    model,
    legacyTwoFactorCalls,
  );
  render(<IdentityManagerTwoFactorSection model={model} />);
  return restore;
}

test("setting up shows the key, then the recovery codes once, then on", async () => {
  const fake = createFakeTwoFactorEngine({
    enabled: false,
    recoveryCodesRemaining: 0,
    requiredByOrganizationIds: ["org-1"],
    sessionVerified: false,
  });
  const restore = renderSection(fake.client);
  try {
    expect(
      await screen.findByText(/An organization you belong to requires/),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Set up" }));
    expect(
      await screen.findByAltText("Authenticator setup QR code"),
    ).toBeTruthy();
    expect(screen.getByText("ABCD EFGH")).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText("123456"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByLabelText("Remember this device for 30 days"));
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));

    const codes = await screen.findByRole("list", { name: "Recovery codes" });
    expect(codes.textContent).toContain("aaaaa-bbbbb");
    expect(fake.calls).toEqual(["setup", "enable:123456:true"]);

    fireEvent.click(screen.getByRole("button", { name: "I saved them" }));
    await waitFor(() => {
      expect(screen.getByText("Recovery codes left")).toBeTruthy();
    });
    expect(screen.queryByText("aaaaa-bbbbb")).toBeNull();
  } finally {
    restore();
  }
});

test("a wrong code keeps the setup and says why", async () => {
  const fake = createFakeTwoFactorEngine(
    {
      enabled: false,
      recoveryCodesRemaining: 0,
      requiredByOrganizationIds: [],
      sessionVerified: false,
    },
    {
      enableFailure: {
        error: "bad",
        errorCode: "two_factor_invalid",
        status: 400,
      },
    },
  );
  const restore = renderSection(fake.client);
  try {
    fireEvent.click(await screen.findByRole("button", { name: "Set up" }));
    fireEvent.change(await screen.findByPlaceholderText("123456"), {
      target: { value: "000000" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));

    expect(
      await screen.findByText("That code did not match. Try again."),
    ).toBeTruthy();
    expect(screen.getByAltText("Authenticator setup QR code")).toBeTruthy();
  } finally {
    restore();
  }
});

test("a seedless install explains that setup needs a device with the recovery phrase", async () => {
  const fake = createFakeTwoFactorEngine({
    enabled: false,
    recoveryCodesRemaining: 0,
    requiredByOrganizationIds: [],
    sessionVerified: false,
  });
  const restore = renderSection(fake.client, SIGNED_IN_SEEDLESS);
  try {
    expect(
      await screen.findByText(
        "Turning on two-factor authentication requires a device with your recovery phrase.",
      ),
    ).toBeTruthy();
    const button = screen.getByRole("button", { name: "Set up" });
    expect(button.hasAttribute("disabled")).toBe(true);
    fireEvent.click(button);
    expect(fake.calls).toEqual([]);
  } finally {
    restore();
  }
});

test("when the local engine is unavailable, shows an explicit error and never falls back to page signing", async () => {
  const legacyCalls: string[] = [];
  const restore = renderSection(null, SIGNED_IN, legacyCalls);
  try {
    expect(
      await screen.findByText(
        "Two-factor authentication requires the local engine. Try again once the engine is ready.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Set up" })).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(legacyCalls).toEqual([]);
  } finally {
    restore();
  }
});

test("useTwoFactorPanel actions fail closed without calling legacy page signing when engineClient is null", async () => {
  const legacyCalls: string[] = [];
  const restore = mockTwoFactorDependencies(null, SIGNED_IN, legacyCalls);
  const panelRef: { current: TwoFactorPanel | null } = { current: null };
  function Probe() {
    panelRef.current = useTwoFactorPanel();
    return null;
  }
  try {
    render(<Probe />);
    await waitFor(() => expect(panelRef.current?.state.status).toBe("failed"));

    for (const runAction of [
      () => panelRef.current?.beginSetup(),
      () => panelRef.current?.enable("123456", true),
      () => panelRef.current?.disable({ code: "123456", method: "totp" }),
      () => panelRef.current?.regenerate({ code: "123456", method: "totp" }),
    ]) {
      let ok: boolean | undefined;
      await act(async () => {
        ok = await runAction();
      });
      expect(ok).toBe(false);
      expect(panelRef.current?.error).toBe(
        "Two-factor authentication requires the local engine. Try again once the engine is ready.",
      );
    }
    expect(legacyCalls).toEqual([]);
  } finally {
    restore();
  }
});
