import { expect, spyOn, test } from "bun:test";
import { TwoFactorLoginError } from "@tearleads/client-sdk";
import * as engineWorkflows from "@tearleads/client-sdk/engine-workflows";
import { LEGAL_TERMS_VERSION } from "@tearleads/validators/legalTerms";
import { act, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import {
  isolateIdentityRuntime,
  renderHookInIdentityRuntime,
} from "../../test/helpers/identity/renderInIdentityRuntime";
import { useIdentity } from "../providers/identity/IdentityProvider";
import {
  AutoProvisioningStatusContext,
  useAutoProvisioningStatus,
} from "./autoProvisioningStatus";
import {
  createLegalTermsAgreementStore,
  LegalTermsAgreementContext,
} from "./onboarding/legalTermsAgreement";
import { useAuthenticateAction } from "./useAuthenticateAction";
import { useRegisterCurrentIdentity } from "./useRegisterCurrentIdentity";

const restores = isolateIdentityRuntime();

/**
 * Publishes the runtime's status, but as an identity recovered from its
 * passphrase on this launch, which the autopilot asks no agreement of.
 */
function RecoveredIdentity({ children }: PropsWithChildren) {
  const status = useAutoProvisioningStatus();
  return (
    <AutoProvisioningStatusContext.Provider
      value={{ ...status, legalTerms: "not-required", recovered: true }}
    >
      {children}
    </AutoProvisioningStatusContext.Provider>
  );
}

async function renderRegistration(options: { recovered?: boolean } = {}) {
  const agreement = createLegalTermsAgreementStore();
  const { view } = await renderHookInIdentityRuntime(
    () => ({
      auth: useAuthenticateAction(),
      identity: useIdentity(),
      registration: useRegisterCurrentIdentity(),
    }),
    {
      around: (runtime) => (
        <LegalTermsAgreementContext.Provider value={agreement}>
          {runtime}
        </LegalTermsAgreementContext.Provider>
      ),
      within: options.recovered
        ? (hook) => <RecoveredIdentity>{hook}</RecoveredIdentity>
        : undefined,
    },
  );
  await act(async () => {
    await view.result.current.identity.generateKey();
  });
  await waitFor(() => {
    expect(view.result.current.registration.canRegisterCurrentIdentity).toBe(
      true,
    );
  });
  return { agreement, view };
}

test("without an agreement, a key this device already binds signs back in, and any other waits", async () => {
  const { view } = await renderRegistration();
  // A key made here has no account, so Register asks first.
  expect(view.result.current.registration.legalTermsRequired).toBe(true);
  const register = spyOn(engineWorkflows, "registerViaEngine");
  const login = spyOn(engineWorkflows, "loginViaEngine").mockImplementation(
    async () => true,
  );
  const boundUserId = spyOn(engineWorkflows, "readEngineBoundUserId");
  restores.push(boundUserId, login, register);
  // Nothing registers or signs in for a key no account holds.
  await act(async () => {
    expect(
      await view.result.current.registration.registerCurrentIdentity(),
    ).toBe(false);
  });
  expect(boundUserId).toHaveBeenCalledTimes(1);
  expect(login).not.toHaveBeenCalled();

  // A key this device binds to an account only signs back in.
  boundUserId.mockImplementation(async () => crypto.randomUUID());
  await act(async () => {
    expect(
      await view.result.current.registration.registerCurrentIdentity(),
    ).toBe(true);
  });
  expect(login).toHaveBeenCalledTimes(1);
  expect(login.mock.calls[0]?.[3]).toMatchObject({ addDevice: false });
  expect(register).not.toHaveBeenCalled();
}, 15_000);

test("Register asks a recovered identity for the agreement, then registers with it, signing in to an account it already has", async () => {
  const { agreement, view } = await renderRegistration({ recovered: true });
  // It may never have registered (created offline), so Register asks.
  expect(view.result.current.registration.legalTermsRequired).toBe(true);
  // The account it already has answers the registration as a duplicate.
  const register = spyOn(
    engineWorkflows,
    "registerViaEngine",
  ).mockResolvedValue({ status: "duplicate-signing-key" });
  const login = spyOn(engineWorkflows, "loginViaEngine").mockImplementation(
    async () => true,
  );
  restores.push(login, register);
  // Without the agreement nothing registers or signs in.
  await act(async () => {
    expect(
      await view.result.current.registration.registerCurrentIdentity(),
    ).toBe(false);
  });
  expect(register).not.toHaveBeenCalled();
  expect(login).not.toHaveBeenCalled();

  act(() => agreement.agree());
  expect(view.result.current.registration.legalTermsRequired).toBe(false);
  await act(async () => {
    expect(
      await view.result.current.registration.registerCurrentIdentity(),
    ).toBe(true);
  });
  expect(register).toHaveBeenCalledTimes(1);
  expect(register.mock.calls[0]?.[3]).toMatchObject({
    acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
  });
  expect(login).toHaveBeenCalledTimes(1);
  expect(login.mock.calls[0]?.[3]).toMatchObject({ addDevice: true });
}, 15_000);

test("a recovered identity passes addDevice on a manual Login click after a 2FA prompt or failure", async () => {
  const { view } = await renderRegistration({ recovered: true });
  let attempts = 0;
  const login = spyOn(engineWorkflows, "loginViaEngine").mockImplementation(
    async (_client, _tearleads, _url, options) => {
      attempts += 1;
      if (attempts === 1) return false;
      if (!options?.twoFactor) {
        throw new TwoFactorLoginError("two_factor_required");
      }
      return true;
    },
  );
  restores.push(login);
  expect(view.result.current.auth.addDeviceLabel).toBeNull();
  // Transient failure (e.g. offline) still passes addDevice: true.
  await act(async () => {
    expect(await view.result.current.auth.authenticate()).toBe(false);
  });
  expect(view.result.current.auth.error).toBe("Authentication failed.");
  // Next click hits 2FA prompt, then submitting the code succeeds.
  await act(async () => {
    expect(await view.result.current.auth.authenticate()).toBe(false);
  });
  expect(view.result.current.auth.twoFactorPrompt).toBe("two_factor_required");
  await act(async () => {
    expect(
      await view.result.current.auth.authenticate({
        code: "123456",
        method: "totp",
        rememberDevice: false,
      }),
    ).toBe(true);
  });
  expect(login.mock.calls.map((call) => call[3]?.addDevice)).toEqual([
    true,
    true,
    true,
  ]);
}, 15_000);
