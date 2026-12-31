import { afterEach, expect, spyOn, test } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import {
  cleanupIdentityManagerTestEnvironment,
  createIdentityManagerHostConfig,
  IdentityManagerTestRuntime,
  TestWebSocket,
} from "../../test/helpers/identity/identityManagerTestRuntime";
import "../../test/helpers/msw/server";
import * as engineAuthActions from "@tearleads/client-sdk/engine-workflows";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../test/helpers/msw/server";
import { useIdentityManagerIdentityMutations } from "../mini-apps/identity-manager/actions/useIdentityManagerIdentityMutations";
import { useIdentity } from "../providers/identity/IdentityProvider";
import { DEVICE_UNKNOWN_MESSAGE } from "./autoAuthentication";
import { useRegisterCurrentIdentity } from "./useRegisterCurrentIdentity";

afterEach(cleanupIdentityManagerTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

async function withRegisterMutations(
  run: (ctx: {
    readonly sdk: Tearleads;
    readonly view: ReturnType<
      typeof renderHook<
        {
          readonly identity: ReturnType<typeof useIdentity>;
          readonly mutations: ReturnType<
            typeof useIdentityManagerIdentityMutations
          >;
          readonly registration: ReturnType<typeof useRegisterCurrentIdentity>;
        },
        unknown
      >
    >;
  }) => Promise<void>,
) {
  const originalWebSocket = globalThis.WebSocket;
  Reflect.set(globalThis, "WebSocket", TestWebSocket);
  const sdkRef: { current: Tearleads | null } = { current: null };
  const wrapper = ({ children }: PropsWithChildren) => (
    <IdentityManagerTestRuntime
      hostConfig={createIdentityManagerHostConfig()}
      onTearleadsReady={(sdk) => {
        sdkRef.current = sdk;
      }}
    >
      {children}
    </IdentityManagerTestRuntime>
  );
  try {
    const view = renderHook(
      () => {
        const identity = useIdentity();
        const registration = useRegisterCurrentIdentity();
        const mutations = useIdentityManagerIdentityMutations({
          clearSessionError: () => {},
          clearSessions: () => {},
          destroyKey: identity.destroyKey,
          hasAccountSession: false,
          logError: () => {},
          signingFingerprint: identity.signingFingerprint,
          registerCurrentIdentity: registration.registerCurrentIdentity,
        });
        return { identity, registration, mutations };
      },
      { wrapper },
    );
    try {
      await act(async () => {
        await view.result.current.identity.generateKey();
      });
      await waitFor(() => {
        expect(
          view.result.current.registration.canRegisterCurrentIdentity,
        ).toBe(true);
      });
      const sdk = sdkRef.current;
      if (!sdk) throw new Error("SDK was not initialized");
      await run({ sdk, view });
    } finally {
      view.unmount();
    }
  } finally {
    Reflect.set(globalThis, "WebSocket", originalWebSocket);
  }
}

interface RecoveryCase {
  readonly outcome: "bound" | "duplicate" | "failed";
  readonly loginSucceeds: boolean;
  /** Its login finds that this install has no device keys for the account. */
  readonly lacksDeviceKeys?: boolean;
  readonly offline: boolean;
  readonly replaceDuringLogin: boolean;
  readonly replaceIdentity: boolean;
}

test.each<RecoveryCase>([
  {
    outcome: "bound",
    lacksDeviceKeys: true,
    replaceIdentity: false,
    loginSucceeds: false,
    replaceDuringLogin: false,
    offline: false,
  },
  {
    outcome: "duplicate",
    lacksDeviceKeys: true,
    replaceIdentity: false,
    loginSucceeds: false,
    replaceDuringLogin: false,
    offline: false,
  },
  {
    outcome: "failed",
    replaceIdentity: false,
    loginSucceeds: false,
    replaceDuringLogin: false,
    offline: false,
  },
  {
    outcome: "failed",
    replaceIdentity: true,
    loginSucceeds: true,
    replaceDuringLogin: false,
    offline: false,
  },
  {
    outcome: "bound",
    replaceIdentity: false,
    loginSucceeds: true,
    replaceDuringLogin: false,
    offline: false,
  },
  {
    outcome: "bound",
    replaceIdentity: true,
    loginSucceeds: true,
    replaceDuringLogin: false,
    offline: false,
  },
  {
    outcome: "bound",
    replaceIdentity: false,
    loginSucceeds: false,
    replaceDuringLogin: false,
    offline: false,
  },
  {
    outcome: "bound",
    replaceIdentity: false,
    loginSucceeds: true,
    replaceDuringLogin: true,
    offline: false,
  },
  {
    outcome: "bound",
    replaceIdentity: false,
    loginSucceeds: false,
    replaceDuringLogin: true,
    offline: false,
  },
  {
    outcome: "bound",
    replaceIdentity: false,
    loginSucceeds: false,
    replaceDuringLogin: false,
    offline: true,
  },
])(
  "registration recovery handles %j",
  async ({
    outcome,
    lacksDeviceKeys = false,
    replaceIdentity,
    loginSucceeds,
    replaceDuringLogin,
    offline,
  }) => {
    const declined = outcome !== "failed";
    await withRegisterMutations(async ({ sdk, view }) => {
      const snapshot = sdk.identity.snapshot;
      const login = spyOn(
        engineAuthActions,
        "loginViaEngine",
      ).mockImplementation(async () => {
        if (offline) sdk.network.setOnline(false);
        if (lacksDeviceKeys) {
          sdk.session.setContext({ signInRefusal: "device_unknown" });
        }
        if (replaceDuringLogin) {
          await view.result.current.identity.generateKey();
        }
        return loginSucceeds;
      });
      const register = spyOn(
        engineAuthActions,
        "registerViaEngine",
      ).mockImplementation(async () => {
        if (replaceIdentity) {
          await view.result.current.identity.generateKey();
        }
        if (outcome === "bound") {
          return {
            status: "identity-already-bound",
            userId: crypto.randomUUID(),
          };
        }
        if (outcome === "duplicate") {
          return { status: "duplicate-signing-key" };
        }
        return null;
      });
      try {
        await act(async () => {
          const result =
            view.result.current.registration.registerCurrentIdentity();
          if (
            declined &&
            !lacksDeviceKeys &&
            !replaceIdentity &&
            !replaceDuringLogin &&
            !loginSucceeds
          ) {
            await expect(result).rejects.toThrow(
              offline ? "no network connection" : "clear local app data",
            );
          } else {
            expect(await result).toBe(
              declined &&
                loginSucceeds &&
                !replaceIdentity &&
                !replaceDuringLogin,
            );
          }
        });
        expect(register).toHaveBeenCalledTimes(1);
        expect(login).toHaveBeenCalledTimes(
          !declined || replaceIdentity ? 0 : 1,
        );
        expect(sdk.identity.snapshot === snapshot).toBe(
          !replaceIdentity && !replaceDuringLogin,
        );
        if (!replaceIdentity && !replaceDuringLogin && !loginSucceeds) {
          await act(async () => {
            await view.result.current.mutations.handleRegisterIdentity();
          });
          expect(view.result.current.mutations.identityError).toContain(
            !declined
              ? "Could not register key."
              : lacksDeviceKeys
                ? DEVICE_UNKNOWN_MESSAGE
                : offline
                  ? "no network connection"
                  : "clear local app data",
          );
          expect(view.result.current.mutations.addDeviceLabel).toBe(
            lacksDeviceKeys ? "Add This Device" : null,
          );
          if (offline)
            expect(view.result.current.mutations.identityError).not.toContain(
              "clear local app data",
            );
        }
      } finally {
        register.mockRestore();
        login.mockRestore();
      }
    });
  },
  15_000,
);

test("a failed Register clears a stale device_unknown refusal from an earlier Login click", async () => {
  await withRegisterMutations(async ({ sdk, view }) => {
    const login = spyOn(engineAuthActions, "loginViaEngine").mockImplementation(
      async () => {
        sdk.session.setContext({ signInRefusal: "device_unknown" });
        return false;
      },
    );
    const register = spyOn(
      engineAuthActions,
      "registerViaEngine",
    ).mockResolvedValue(null);
    try {
      await act(async () => {
        expect(await view.result.current.mutations.authenticate()).toBe(false);
      });
      expect(view.result.current.mutations.addDeviceLabel).toBe(
        "Add This Device",
      );
      expect(view.result.current.mutations.identityError).toBe(
        DEVICE_UNKNOWN_MESSAGE,
      );

      await act(async () => {
        await view.result.current.mutations.handleRegisterIdentity();
      });
      expect(view.result.current.mutations.addDeviceLabel).toBeNull();
      expect(view.result.current.mutations.identityError).toBe(
        "Could not register key.",
      );
    } finally {
      register.mockRestore();
      login.mockRestore();
    }
  });
}, 15_000);
