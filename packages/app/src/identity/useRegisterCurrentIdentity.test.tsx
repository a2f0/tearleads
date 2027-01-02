import { expect, spyOn, test } from "bun:test";
import * as engineAuthActions from "@tearleads/client-sdk/engine-workflows";
import { act, waitFor } from "@testing-library/react";
import {
  isolateIdentityRuntime,
  renderHookInIdentityRuntime,
} from "../../test/helpers/identity/renderInIdentityRuntime";
import { useIdentityManagerIdentityMutations } from "../mini-apps/identity-manager/actions/useIdentityManagerIdentityMutations";
import { useIdentity } from "../providers/identity/IdentityProvider";
import { DEVICE_UNKNOWN_MESSAGE } from "./autoAuthentication";
import { useRegisterCurrentIdentity } from "./useRegisterCurrentIdentity";

const restores = isolateIdentityRuntime();

/** The hooks of Register, for an identity that has no account yet. */
async function renderRegistration() {
  const { tearleads: sdk, view } = await renderHookInIdentityRuntime(() => {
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
  });
  await act(async () => {
    await view.result.current.identity.generateKey();
  });
  await waitFor(() => {
    expect(view.result.current.registration.canRegisterCurrentIdentity).toBe(
      true,
    );
  });
  return { sdk, view };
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
    const { sdk, view } = await renderRegistration();
    const snapshot = sdk.identity.snapshot;
    const login = spyOn(engineAuthActions, "loginViaEngine").mockImplementation(
      async () => {
        if (offline) sdk.network.setOnline(false);
        if (lacksDeviceKeys) {
          sdk.session.setContext({ signInRefusal: "device_unknown" });
        }
        if (replaceDuringLogin) {
          await view.result.current.identity.generateKey();
        }
        return loginSucceeds;
      },
    );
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
    restores.push(login, register);
    await act(async () => {
      const result = view.result.current.registration.registerCurrentIdentity();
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
          declined && loginSucceeds && !replaceIdentity && !replaceDuringLogin,
        );
      }
    });
    expect(register).toHaveBeenCalledTimes(1);
    expect(login).toHaveBeenCalledTimes(!declined || replaceIdentity ? 0 : 1);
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
  },
  15_000,
);

test("a failed Register clears a stale device_unknown refusal from an earlier Login click", async () => {
  const { sdk, view } = await renderRegistration();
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
  restores.push(login, register);
  await act(async () => {
    expect(await view.result.current.mutations.authenticate()).toBe(false);
  });
  expect(view.result.current.mutations.addDeviceLabel).toBe("Add This Device");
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
}, 15_000);
