import type { Tearleads } from "@tearleads/client-sdk";
import { sha256Hex } from "@tearleads/crypto";
import { render } from "@testing-library/react";
import type { AppHostConfig } from "../../../src/host/AppHostConfig";
import { useIdentity } from "../../../src/providers/identity/IdentityProvider";
import { useLogEntries } from "../../../src/providers/logging/LogProvider";
import { useTearleads } from "../../../src/providers/sdk/TearleadsProvider";
import {
  type SeedRunnerContextValue,
  useSeedRunner,
} from "../../../src/providers/seed/SeedRunnerProvider";
import {
  DualPaneProvider,
  PaneSideProvider,
} from "../../../src/shell/pane/dual-pane";
import { PaneProvider } from "../../../src/shell/pane/runtime/PaneProvider";
import { AppLayoutTestProviders } from "../appLayoutTestProviders";
import { bootRealEngineAppRuntime } from "../engine/rustEngineStoreTestHarness";

export function createMinimalContinuityAssetMap(): ReadonlyMap<
  string,
  Uint8Array
> {
  const encoder = new TextEncoder();
  const seedBytes = encoder.encode(
    JSON.stringify({
      contacts: [],
      files: [],
      folders: [],
      groups: [],
      identitySeedPhrase:
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      notes: [{ text: "Wave 8A Continuity Note\n\nSeeded via Rust WASM" }],
      schemaVersion: 10,
    }),
  );
  const expectationsBytes = encoder.encode(
    JSON.stringify({ schemaVersion: 1 }),
  );
  const manifestBytes = encoder.encode(
    JSON.stringify({
      files: [
        {
          bytes: seedBytes.byteLength,
          path: "tearleads/seed.json",
          sha256: sha256Hex(seedBytes),
        },
        {
          bytes: expectationsBytes.byteLength,
          path: "tearleads/expectations.json",
          sha256: sha256Hex(expectationsBytes),
        },
      ],
    }),
  );
  return new Map<string, Uint8Array>([
    ["manifest.json", manifestBytes],
    ["tearleads/seed.json", seedBytes],
    ["tearleads/expectations.json", expectationsBytes],
  ]);
}

export async function bootSeedRunnerEngineWithProbe(
  options: Omit<Parameters<typeof bootRealEngineAppRuntime>[0], "children">,
) {
  const captured: { runner: SeedRunnerContextValue | null } = { runner: null };

  function Probe() {
    captured.runner = useSeedRunner();
    return null;
  }

  const booted = await bootRealEngineAppRuntime({
    ...options,
    children: <Probe />,
  });

  return { booted, captured };
}

export interface SeedRunnerPaneProbe {
  createNewIdentity: (() => Promise<boolean>) | null;
  logMessages: readonly string[];
  runner: SeedRunnerContextValue | null;
  sdk: Tearleads | null;
}

export function renderSeedRunnerInPane(hostConfig: AppHostConfig): {
  readonly probe: SeedRunnerPaneProbe;
  readonly unmount: () => void;
} {
  const probe: SeedRunnerPaneProbe = {
    createNewIdentity: null,
    logMessages: [],
    runner: null,
    sdk: null,
  };

  function Probe() {
    probe.runner = useSeedRunner();
    probe.sdk = useTearleads();
    probe.createNewIdentity = useIdentity().createIdentity;
    probe.logMessages = useLogEntries().map((entry) => entry.message);
    return null;
  }

  const view = render(
    <AppLayoutTestProviders>
      <DualPaneProvider>
        <PaneSideProvider side="left">
          <PaneProvider hostConfig={hostConfig}>
            <Probe />
          </PaneProvider>
        </PaneSideProvider>
      </DualPaneProvider>
    </AppLayoutTestProviders>,
  );

  return { probe, unmount: view.unmount };
}
