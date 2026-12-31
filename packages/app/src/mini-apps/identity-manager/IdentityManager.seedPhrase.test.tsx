import { afterEach, expect, test } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import { createIdentitySeedPhraseFromEntropy } from "@tearleads/crypto";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import {
  createIdentityManagerHostConfig,
  IdentityManagerTestRuntime,
  TestWebSocket,
} from "../../../test/helpers/identity/identityManagerTestRuntime";
import { cleanupRecoveryKeyTestEnvironment } from "../../../test/helpers/identity/recoveryKeyTestKit";
import "../../../test/helpers/msw/server";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import { IdentityManager } from "./IdentityManager";

const TEST_HOST_CONFIG = createIdentityManagerHostConfig();

afterEach(cleanupRecoveryKeyTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

test("identity manager exposes the recovery key for seed-backed identities", async () => {
  const originalWebSocket = globalThis.WebSocket;
  const tearleadsRef: { current: Tearleads | null } = { current: null };

  try {
    Reflect.set(globalThis, "WebSocket", TestWebSocket);
    const view = render(
      <IdentityManagerTestRuntime
        hostConfig={TEST_HOST_CONFIG}
        onTearleadsReady={(sdk) => {
          tearleadsRef.current = sdk;
        }}
      >
        <IdentityManager />
      </IdentityManagerTestRuntime>,
    );

    fireEvent.click(view.getByRole("button", { name: "Recovery Key" }));

    expect(view.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Backup",
      "Recovery",
    ]);
    expect(
      view.getByRole("tab", { name: "Backup" }).getAttribute("aria-selected"),
    ).toBe("true");
    expect(view.queryByLabelText("Restore passphrase")).toBeNull();

    await waitFor(() => {
      expect(tearleadsRef.current).toBeTruthy();
    });

    const tearleads = tearleadsRef.current;
    if (!tearleads) {
      throw new Error("Expected Tearleads SDK to be available after render.");
    }

    const seedPhrase = createIdentitySeedPhraseFromEntropy(
      new Uint8Array(32).fill(0xab),
    );

    await act(async () => {
      await tearleads.identity.importSeedPhrase(seedPhrase);
    });

    expect(
      await view.findByRole("button", { name: "View Recovery Key" }),
    ).toBeTruthy();
    // The passphrase stays off screen until the disclosure is acknowledged.
    expect(view.queryByDisplayValue(seedPhrase)).toBeNull();
    expect(
      await view.findByRole("button", { name: "Copy Recovery Key" }),
    ).toBeTruthy();
    expect(
      await view.findByRole("button", { name: "Download Recovery Key" }),
    ).toBeTruthy();
    expect(view.queryByText("Available")).toBeNull();
  } finally {
    Reflect.set(globalThis, "WebSocket", originalWebSocket);
  }
});

test("identity manager restores a recovery key from a typed passphrase", async () => {
  const originalWebSocket = globalThis.WebSocket;
  const tearleadsRef: { current: Tearleads | null } = { current: null };

  try {
    Reflect.set(globalThis, "WebSocket", TestWebSocket);
    const view = render(
      <IdentityManagerTestRuntime
        hostConfig={TEST_HOST_CONFIG}
        onTearleadsReady={(sdk) => {
          tearleadsRef.current = sdk;
        }}
      >
        <IdentityManager />
      </IdentityManagerTestRuntime>,
    );

    fireEvent.click(view.getByRole("button", { name: "Recovery Key" }));
    fireEvent.click(view.getByRole("tab", { name: "Recovery" }));

    await waitFor(() => {
      expect(tearleadsRef.current).toBeTruthy();
    });

    const tearleads = tearleadsRef.current;
    if (!tearleads) {
      throw new Error("Expected Tearleads SDK to be available after render.");
    }

    const seedPhrase = createIdentitySeedPhraseFromEntropy(
      new Uint8Array(32).fill(0xcd),
    );
    const restoreInput = await view.findByLabelText("Restore passphrase");
    expect(
      view.getByRole("tab", { name: "Recovery" }).getAttribute("aria-selected"),
    ).toBe("true");
    expect(
      view.queryByRole("button", { name: "View Recovery Key" }),
    ).toBeNull();

    fireEvent.change(restoreInput, {
      target: {
        value: `\n${seedPhrase.toUpperCase().replaceAll(" ", "  ")}\n`,
      },
    });
    fireEvent.click(
      view.getByRole("button", { name: "Restore from Passphrase" }),
    );

    await waitFor(() => {
      expect(tearleads.identity.seedPhrase).toBe(seedPhrase);
    });
    // The key lands before the restore signs in, and leaving the Recovery tab
    // abandons a restore still under way: wait for it to finish first.
    expect(await view.findByText("Recovery key restored.")).toBeTruthy();
    // A restored key is a new key: it stays hidden until acknowledged.
    fireEvent.click(view.getByRole("tab", { name: "Backup" }));
    expect(
      await view.findByRole("button", { name: "View Recovery Key" }),
    ).toBeTruthy();
    expect(view.queryByDisplayValue(seedPhrase)).toBeNull();
    expect(view.getByText("Recovery key restored.")).toBeTruthy();
  } finally {
    Reflect.set(globalThis, "WebSocket", originalWebSocket);
  }
});
