import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createEngineClient,
  createMemoryBlobStore,
  type EngineTransportPushHandlers,
  type Tearleads,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import {
  createTestTearleads,
  createWorkflowTransportHarness,
  makeBaseSyncStatus,
  openWasmEngineClientForTest,
} from "../../../test/helpers/engineIntegrationHarness";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import {
  createLegalTermsAgreementStore,
  LegalTermsAgreementContext,
} from "../../identity/legalTermsAgreement";
import { useLegalTermsRequirement } from "../../identity/useLegalTermsRequirement";
import { useRegisterCurrentIdentity } from "../../identity/useRegisterCurrentIdentity";
import {
  type TwoFactorPanel,
  useTwoFactorPanel,
} from "../../mini-apps/identity-manager/two-factor/useTwoFactorPanel";
import { AppRuntimeProvider } from "../AppRuntimeProvider";
import { useVaultReady } from "../db/DatabaseProvider";
import { AppHostConfigProvider } from "../host/AppHostConfigProvider";
import { useIdentity } from "../identity/IdentityProvider";
import * as Runtime from "../sdk/TearleadsProvider";
import {
  type EngineHostContextValue,
  EngineProvider,
  useOptionalEngineHost,
} from "./EngineProvider";
import {
  approveEngineDevicePairing,
  inspectEngineDevicePairing,
  isEnginePairingCandidate,
} from "./enginePairingAndDevices";
import {
  readRecordField,
  runEngineRemoteAuthWorkflow,
} from "./engineRemoteWorkflow";

const restorers: Array<() => void> = [];

afterEach(() => {
  cleanup();
  while (restorers.length > 0) {
    restorers.pop()?.();
  }
});

test("useTwoFactorPanel forwards setupChallenge through EngineClient and pairing enforces commitment match", async () => {
  const seenEnableChallenges: string[] = [];
  const tearleads = await createTestTearleads({
    authenticated: true,
    organizationId: "org-1",
    userId: "user-1",
  });
  const harness = createWorkflowTransportHarness({
    onWorkflow: (_kind, operation, input) => {
      if (operation === "twoFactorStatus") {
        return {
          data: {
            enabled: false,
            recoveryCodesRemaining: 0,
            requiredByOrganizationIds: [],
            sessionVerified: false,
          },
          ok: true,
        };
      }
      if (operation === "twoFactorSetup") {
        return {
          data: { setupChallenge: "chal-2fa-99" },
          ok: true,
          sensitiveData: {
            otpauthUri: "otpauth://totp/tearleads",
            secret: "JBSWY3DPEHPK3PXP",
          },
        };
      }
      if (operation === "twoFactorEnable") {
        seenEnableChallenges.push(
          String(readRecordField(input, "setupChallenge") ?? ""),
        );
        return {
          data: {},
          ok: true,
          sensitiveData: {
            deviceToken: "dev-tok-99",
            recoveryCodes: ["REC-1"],
          },
        };
      }
      if (operation === "inspectDevicePairing") {
        return {
          data: {
            commitmentHex: "commit-expected",
            descriptor: { os: "macOS", platform: "desktop" },
            deviceId: "dev-9",
            encapsulationKeyFingerprint: "enc-fp",
            expiresAt: "2026-12-31T00:00:00Z",
            pairingId: "pair-9",
            sasCode: "654321",
            signingKeyFingerprint: "sig-fp",
          },
          ok: true,
        };
      }
      return { data: {}, ok: true };
    },
  });

  const sdkSpy = spyOn(Runtime, "useTearleads").mockReturnValue(
    tearleads as unknown as Tearleads,
  );
  restorers.push(
    () => sdkSpy.mockRestore(),
    () => tearleads.dispose(),
  );

  let host: EngineHostContextValue | null = null;
  let panel: TwoFactorPanel | null = null;
  function Probe({ active }: { readonly active: boolean }) {
    host = useOptionalEngineHost();
    return active ? <PanelMount /> : null;
  }
  function PanelMount() {
    panel = useTwoFactorPanel();
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "https://api.example.test",
    createEngineClient: async () => harness.client,
    wsUrl: "wss://api.example.test/events",
  });
  const view = render(
    <AppHostConfigProvider value={hostConfig}>
      <EngineProvider>
        <Probe active={false} />
      </EngineProvider>
    </AppHostConfigProvider>,
  );

  await act(async () => {
    await host?.open({
      dbName: "two-factor-hook-test",
      key: "k",
      persistence: "memory",
      scopeKey: "scope-2fa",
    });
  });
  view.rerender(
    <AppHostConfigProvider value={hostConfig}>
      <EngineProvider>
        <Probe active />
      </EngineProvider>
    </AppHostConfigProvider>,
  );
  await waitFor(() => expect(panel?.state.status).toBe("off"));

  await act(async () => {
    await panel?.beginSetup();
  });
  await waitFor(() => expect(panel?.state.status).toBe("setting-up"));

  await act(async () => {
    await panel?.enable("123456", true);
  });
  expect(seenEnableChallenges).toEqual(["chal-2fa-99"]);
  expect(tearleads.session.snapshot.twoFactorDeviceToken).toBe("dev-tok-99");

  // Engine-inspected candidates carry empty public key fields (real keys stay
  // pinned in Rust AuthRuntimeScratch) and are tracked so they can neither be
  // mutated/replayed on a different pairingId nor passed to legacy approvePairing.
  const inspected = await inspectEngineDevicePairing(harness.client, "tok-9");
  expect(inspected.status).toBe("ready");
  if (inspected.status === "ready") {
    expect(isEnginePairingCandidate(inspected.candidate)).toBe(true);
    expect(inspected.candidate.signingPublicKey).toBe("");
    expect(inspected.candidate.encapsulationPublicKey).toBe("");

    const tampered = await approveEngineDevicePairing(
      harness.client,
      tearleads,
      { ...inspected.candidate, commitmentHex: "commit-tampered" },
    );
    expect(tampered.status).toBe("unavailable");

    const uninspected = await approveEngineDevicePairing(
      harness.client,
      tearleads,
      { ...inspected.candidate, pairingId: "pair-never-inspected" },
    );
    expect(uninspected.status).toBe("unavailable");
  }
  view.unmount();
});

test("runEngineRemoteAuthWorkflow ignores sticky pre-dispatch lastWorkflowResult when requestId is null", async () => {
  let push: EngineTransportPushHandlers | null = null;
  let calls = 0;
  const stickyResult = {
    data: { run: 1 },
    kind: "remoteAuthWorkflow" as const,
    ok: true as const,
    operation: "twoFactorStatus",
    requestId: null,
  };
  const stickyClient = createEngineClient({
    async close() {},
    async execute(command) {
      if (command.method === "remoteAuthWorkflow") {
        calls += 1;
        if (calls === 1) {
          return {
            kind: "syncStatus",
            status: makeBaseSyncStatus({ lastWorkflowResult: stickyResult }),
          };
        }
        queueMicrotask(() => {
          push?.onSyncStatus?.(
            makeBaseSyncStatus({
              lastWorkflowResult: {
                ...stickyResult,
                data: { run: 2 },
              },
            }),
          );
        });
        return {
          kind: "syncStatus",
          status: makeBaseSyncStatus({ lastWorkflowResult: stickyResult }),
        };
      }
      return { kind: "closed" };
    },
    subscribePushEvents(handlers) {
      push = handlers;
      return () => {
        push = null;
      };
    },
  });
  try {
    const first = await runEngineRemoteAuthWorkflow(stickyClient, {
      operation: "twoFactorStatus",
    });
    const second = await runEngineRemoteAuthWorkflow(stickyClient, {
      operation: "twoFactorStatus",
    });
    expect(first).toEqual({ run: 1 });
    expect(second).toEqual({ run: 2 });
  } finally {
    await stickyClient.close();
  }
});

test("useVaultReady, useRegisterCurrentIdentity, and useLegalTermsRequirement unlock in rust-engine mode", async () => {
  const captured: {
    canRegister: boolean;
    generateKey: (() => Promise<boolean>) | null;
    termsStatus: string;
    vaultReady: boolean;
  } = {
    canRegister: false,
    generateKey: null,
    termsStatus: "",
    vaultReady: false,
  };

  function Probe() {
    captured.vaultReady = useVaultReady().vaultReady;
    captured.canRegister =
      useRegisterCurrentIdentity().canRegisterCurrentIdentity;
    captured.termsStatus = useLegalTermsRequirement(false);
    captured.generateKey = useIdentity().generateKey;
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "https://api.example.test",
    createBlobStore: () => createMemoryBlobStore(),
    createEngineClient: () =>
      openWasmEngineClientForTest({
        migrate: false,
        runtimePeerSeed: "wave7b-auth-hooks-peer",
      }),
    disableLocalIdentityPersistence: true,
    storagePersistence: {
      databasePersistence: "memory",
      requestPersistentStorage: false,
    },
    wsUrl: "wss://api.example.test/events",
  });

  const agreements = createLegalTermsAgreementStore(null);
  const view = render(
    <LegalTermsAgreementContext.Provider value={agreements}>
      <AppRuntimeProvider
        autoProvisionEnabled={false}
        engineRuntimeMode="rust-engine"
        hostConfig={hostConfig}
      >
        <Probe />
      </AppRuntimeProvider>
    </LegalTermsAgreementContext.Provider>,
  );

  await act(async () => {
    await captured.generateKey?.();
  });

  await waitFor(
    () => {
      expect({
        canRegister: captured.canRegister,
        termsStatus: captured.termsStatus,
        vaultReady: captured.vaultReady,
      }).toEqual({
        canRegister: true,
        termsStatus: "required",
        vaultReady: true,
      });
    },
    { timeout: 2_000 },
  );

  view.unmount();
});
