import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createEngineClient,
  type EngineTransportPushHandlers,
  type Tearleads,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import {
  createRustEngineHostConfigForTest,
  createTestTearleads,
  createWorkflowTransportHarness,
  makeBaseSyncStatus,
  makeInspectPairingDataFixture,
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
          data: makeInspectPairingDataFixture({
            commitmentHex: "commit-expected",
            deviceId: "dev-9",
            pairingId: "pair-9",
            sasCode: "654321",
          }),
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
          status: makeBaseSyncStatus({
            // Return a structurally equal clone (distinct object identity)
            // matching real worker JSON/structuredClone decoding.
            lastWorkflowResult: structuredClone(stickyResult),
          }),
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

  const hostConfig = createRustEngineHostConfigForTest(() =>
    openWasmEngineClientForTest({
      migrate: false,
      runtimePeerSeed: "wave7b-auth-hooks-peer",
    }),
  );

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

test("fresh client ignores pre-existing syncStatus result and drains secrets on abort", async () => {
  const pushRef: { current: EngineTransportPushHandlers | null } = {
    current: null,
  };
  const claimedTokens: Array<{
    readonly claimToken: string;
    readonly workflowId: number;
  }> = [];
  const preExistingResult = {
    data: { stale: true },
    kind: "remoteAuthWorkflow" as const,
    ok: true as const,
    operation: "twoFactorStatus",
    requestId: null,
  };
  const client = createEngineClient({
    async close() {},
    async execute(command) {
      if (command.method === "syncStatus") {
        return {
          kind: "syncStatus",
          status: makeBaseSyncStatus({ lastWorkflowResult: preExistingResult }),
        };
      }
      if (command.method === "takeRemoteWorkflowResult") {
        claimedTokens.push({
          claimToken: command.claimToken,
          workflowId: command.workflowId,
        });
        return {
          kind: "remoteWorkflowResult",
          result: { found: false, workflowId: command.workflowId },
        };
      }
      if (command.method === "remoteAuthWorkflow") {
        if (command.input.operation === "twoFactorStatus") {
          queueMicrotask(() => {
            pushRef.current?.onSyncStatus?.(
              makeBaseSyncStatus({
                lastWorkflowResult: {
                  ...preExistingResult,
                  data: { fresh: true },
                },
              }),
            );
          });
          return {
            kind: "syncStatus",
            status: makeBaseSyncStatus({
              lastWorkflowResult: structuredClone(preExistingResult),
            }),
          };
        }
        return {
          kind: "syncStatus",
          status: makeBaseSyncStatus({ pendingHttpRequestId: 777 }),
        };
      }
      return { kind: "closed" };
    },
    subscribePushEvents(handlers) {
      pushRef.current = handlers;
      return () => {
        pushRef.current = null;
      };
    },
  });

  try {
    // 1. Fresh client must seed prior from syncStatus and wait for fresh push.
    const first = await runEngineRemoteAuthWorkflow(client, {
      operation: "twoFactorStatus",
    });
    expect(first).toEqual({ fresh: true });

    // 2. Aborting a workflow with a claimToken drains stashed secrets when late completion lands.
    const controller = new AbortController();
    const pending = runEngineRemoteAuthWorkflow(
      client,
      {
        claimToken: "secret-claim-777",
        operation: "twoFactorSetup",
        rootSigningPublicKeyBase64: "pub",
        rootSigningSecretKeyBase64: "sec",
      },
      { signal: controller.signal },
    );
    queueMicrotask(() => controller.abort());
    await expect(pending).rejects.toThrow("aborted");

    // Simulate late HTTP completion announcing a stashed sensitive payload.
    pushRef.current?.onSyncStatus?.(
      makeBaseSyncStatus({
        lastWorkflowResult: {
          data: { setupChallenge: "c" },
          kind: "remoteAuthWorkflow",
          ok: true,
          operation: "twoFactorSetup",
          requestId: 777,
          sensitiveResultAvailable: true,
        },
        pendingHttpRequestId: null,
      }),
    );
    await waitFor(() => {
      expect(claimedTokens.length).toBeGreaterThanOrEqual(2);
      expect(claimedTokens[claimedTokens.length - 1]).toEqual({
        claimToken: "secret-claim-777",
        workflowId: 777,
      });
    });
  } finally {
    await client.close();
  }
});
