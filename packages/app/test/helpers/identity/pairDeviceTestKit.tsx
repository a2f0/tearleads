import { expect } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import { createIdentitySeedPhraseFromEntropy } from "@tearleads/crypto";
import {
  SystemTray,
  type SystemTrayDefinition,
  SystemTrayProvider,
} from "@tearleads/windowing";
import {
  act,
  fireEvent,
  type RenderResult,
  render,
  waitFor,
} from "@testing-library/react";
import { type ComponentType, type ReactNode, useEffect } from "react";
import { useLogEntries } from "../../../src/providers/logging/LogProvider";
import {
  createIdentityManagerHostConfig,
  IdentityManagerTestRuntime,
} from "./identityManagerTestRuntime";

function LogProbe({
  onChange,
}: {
  readonly onChange: (messages: readonly string[]) => void;
}) {
  const entries = useLogEntries();
  useEffect(() => {
    onChange(entries.map((entry) => entry.message));
  }, [entries, onChange]);
  return null;
}

export async function renderPairDeviceInRuntime(
  PairDeviceTrayApp: ComponentType,
  entropyByte?: number,
  options: {
    readonly authenticated?: boolean;
    readonly browserManagedKeyring?: boolean;
    readonly extra?: ReactNode;
    readonly seedless?: boolean;
    readonly wrapTray?: (node: ReactNode) => ReactNode;
  } = {},
): Promise<{
  readonly getLogs: () => readonly string[];
  readonly seedPhrase: string | null;
  readonly tearleads: Tearleads;
  readonly view: RenderResult;
}> {
  const definition: SystemTrayDefinition<"pair-device"> = {
    apps: {
      "pair-device": { component: PairDeviceTrayApp, title: "Pair Device" },
    },
    order: ["pair-device"],
  };
  const sdkRef: { current: Tearleads | null } = { current: null };
  const logsRef: { current: readonly string[] } = { current: [] };
  const trayNode = options.wrapTray ? (
    options.wrapTray(<SystemTray />)
  ) : (
    <SystemTray />
  );
  const view = render(
    <SystemTrayProvider definition={definition} storageKey="test.pair.tray">
      <IdentityManagerTestRuntime
        hostConfig={createIdentityManagerHostConfig({
          browserManagedKeyring: options.browserManagedKeyring ?? false,
        })}
        onTearleadsReady={(sdk) => {
          sdkRef.current = sdk;
        }}
      >
        <LogProbe
          onChange={(messages) => {
            logsRef.current = messages;
          }}
        />
        {options.extra}
        {trayNode}
      </IdentityManagerTestRuntime>
    </SystemTrayProvider>,
  );

  await waitFor(() => expect(sdkRef.current).not.toBeNull());
  const tearleads = sdkRef.current;
  if (!tearleads) {
    throw new Error("Expected Tearleads SDK to be available after render.");
  }

  let seedPhrase: string | null = null;
  if (entropyByte !== undefined) {
    seedPhrase = createIdentitySeedPhraseFromEntropy(
      new Uint8Array(32).fill(entropyByte),
    );
    await act(async () => {
      await tearleads.identity.importSeedPhrase(seedPhrase as string);
      if (options.seedless) {
        await tearleads.identity.discardRootSecrets();
      }
      if (options.authenticated !== false) {
        tearleads.session.setContext({
          authToken: "test-auth-token",
          isAuthenticated: true,
          organizationId: "org-test",
          userId: "user-test",
        });
      }
    });
    if (!options.wrapTray && options.authenticated !== false) {
      await view.findByRole("button", { name: "Pair Device" });
    }
  }

  return {
    getLogs: () => logsRef.current,
    seedPhrase: options.seedless ? null : seedPhrase,
    tearleads,
    view,
  };
}

export function openPairDeviceDialog(view: RenderResult) {
  fireEvent.click(view.getByRole("button", { name: "Pair Device" }));
}
