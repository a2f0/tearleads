import type {
  EngineClient,
  Tearleads,
  UserDeviceDescriptor,
} from "@tearleads/client-sdk";
import {
  type EngineRegisterOutcome,
  readEngineBoundUserId,
  registerViaEngine,
} from "@tearleads/client-sdk/engine-workflows";
import { useCallback } from "react";
import { useCryptoSession } from "../providers/crypto/CryptoSessionProvider";
import { useVaultReady } from "../providers/db/DatabaseProvider";
import { useAppHostConfig } from "../providers/host/AppHostConfigProvider";
import { useDetectDeviceDescriptor } from "../providers/host/useDetectDeviceDescriptor";
import { useIdentity } from "../providers/identity/IdentityProvider";
import { useTearleads } from "../providers/sdk/TearleadsProvider";
import { selfPaneLabel, usePaneSideOptional } from "../shell/pane/dual-pane";
import { useAutoProvisioningStatus } from "./autoProvisioningStatus";
import { personalOrganizationName } from "./onboarding/accountNamingMachine";
import {
  useLegalTermsAgreement,
  useLegalTermsAgreementStore,
} from "./onboarding/legalTermsAgreement";
import { RegistrationRecoveryError } from "./recovery/registrationRecoveryError";

export interface RegisterCurrentIdentityOptions {
  /**
   * What the user asked to be called: names the personal org `<name>'s Org`
   * and the account's own roster entry. Defaults to the name the user gave the
   * autopilot, if any, else the SDK's "Personal Org" and "You".
   */
  readonly accountName?: string | undefined;
}

export interface RegisterCurrentIdentityResult {
  /**
   * The current identity could register now; a new account also needs the
   * legal terms agreed ({@link RegisterCurrentIdentityResult.legalTermsRequired}).
   */
  canRegisterCurrentIdentity: boolean;
  /**
   * Registration records the agreement, so the person is asked first,
   * including for a key recovered from its passphrase. An identity this
   * device already binds to an account signs back in instead.
   */
  legalTermsRequired: boolean;
  registerCurrentIdentity: (
    options?: RegisterCurrentIdentityOptions,
  ) => Promise<boolean>;
}

interface RegistrationNames {
  readonly organizationProfileName?: string | undefined;
  readonly rosterProfileNickname?: string | undefined;
}

/**
 * The personal org's and own roster entry's names a registration seeds: a
 * demo pane's peer label, else what the user asked to be called, else the
 * SDK's defaults ("Personal Org", "You").
 */
function registrationNames(
  peerLabel: string | null,
  accountName: string | undefined,
): RegistrationNames {
  if (peerLabel) {
    return {
      organizationProfileName: `${peerLabel}'s Org`,
      rosterProfileNickname: `${peerLabel} (You)`,
    };
  }
  return accountName
    ? {
        organizationProfileName: personalOrganizationName(accountName),
        rosterProfileNickname: accountName,
      }
    : {};
}

type RegistrationResponse = Awaited<
  ReturnType<Tearleads["session"]["registerIdentity"]>
>;

/**
 * Registers carrying the agreed revision, read when it starts so one that
 * follows the agreement at once carries it. Without one, only a key this
 * device already binds to an account goes on, declined as registration would
 * decline it, to sign back in; any other waits for the agreement.
 */
async function registerWithAgreement(
  tearleads: Tearleads,
  agreedVersion: string | null,
  names: RegistrationNames,
  deviceDescriptor: UserDeviceDescriptor,
  engine: {
    readonly apiBaseUrl: string;
    readonly client: EngineClient | null;
  },
): Promise<
  RegistrationResponse | EngineRegisterOutcome | "awaiting-agreement"
> {
  if (engine.client) {
    if (agreedVersion !== null) {
      return registerViaEngine(engine.client, tearleads, engine.apiBaseUrl, {
        acceptedLegalTermsVersion: agreedVersion,
        deviceDescriptor,
        ...names,
      });
    }
    const fingerprint = tearleads.identity.signingFingerprint;
    const userId = fingerprint
      ? await readEngineBoundUserId(
          engine.client,
          engine.apiBaseUrl,
          fingerprint,
        )
      : null;
    return userId === null
      ? "awaiting-agreement"
      : { status: "identity-already-bound", userId };
  }
  if (agreedVersion !== null) {
    return tearleads.session.registerIdentity({
      acceptedLegalTermsVersion: agreedVersion,
      deviceDescriptor,
      ...names,
    });
  }
  const userId = await tearleads.session.boundUserId();
  return userId === null
    ? "awaiting-agreement"
    : { status: "identity-already-bound", userId };
}

/**
 * A registration declined as an existing identity (local binding or duplicate
 * signing key) recovers through proof of key ownership. Neither permits
 * publishing a replaced identity. A declined key that cannot sign back in says
 * why.
 */
async function signBackIn(
  tearleads: Tearleads,
  login: () => Promise<boolean>,
  identitySnapshot: Tearleads["identity"]["snapshot"],
): Promise<boolean> {
  if (
    tearleads.identity.snapshot === identitySnapshot &&
    tearleads.session.isAuthenticated
  ) {
    return true;
  }
  const recovered = await login();
  if (tearleads.identity.snapshot !== identitySnapshot) return false;
  if (tearleads.session.isAuthenticated) return true;
  // The page shows why this install was refused, and what to do about it.
  const refused = tearleads.session.snapshot.signInRefusal !== null;
  if (!recovered && !refused) {
    throw new RegistrationRecoveryError(tearleads.network.online);
  }
  return recovered;
}

export function useRegisterCurrentIdentity(): RegisterCurrentIdentityResult {
  const { encapsulationKeyPair, signingFingerprint, signingKeyPair } =
    useIdentity();
  const { engineClient, vaultReady } = useVaultReady(signingFingerprint);
  const { userId, containerId, login, loginWithChallenge } = useCryptoSession();
  const tearleads = useTearleads();
  const detectDeviceDescriptor = useDetectDeviceDescriptor();
  // Demo-only: name each pane's bootstrapped personal org after its peer label
  // ("Peer 1's Org") and its own roster entry "Peer 1 (You)", matching the
  // peer-labeled self contact. usePaneSideOptional stays null in the regular
  // app (whose runtime mounts outside any PaneSideProvider). There a manual
  // Register (say, after an offline first launch) keeps the name the user
  // already gave; the autopilot, which provides that name, passes it
  // explicitly.
  const hostConfig = useAppHostConfig();
  const { seedPeerIdentities } = hostConfig.profile.features;
  const paneSide = usePaneSideOptional();
  const peerLabel =
    seedPeerIdentities && paneSide ? selfPaneLabel(paneSide) : null;
  const {
    accountNaming,
    legalTerms: legalTermsRequirement,
    recovered = false,
  } = useAutoProvisioningStatus();
  const { agreedVersion } = useLegalTermsAgreement();
  const legalTerms = useLegalTermsAgreementStore();
  const givenName =
    accountNaming.status === "named" ? accountNaming.name : undefined;

  const canRegisterCurrentIdentity =
    signingKeyPair !== null &&
    encapsulationKeyPair !== null &&
    userId === null &&
    containerId !== null &&
    vaultReady;

  const registerCurrentIdentity = useCallback(
    async (options?: RegisterCurrentIdentityOptions): Promise<boolean> => {
      if (!canRegisterCurrentIdentity) return false;

      // Detection awaits, so the gate above, read at render, may be stale by
      // the time it resolves. The SDK (and engine binding check) reads its
      // keys, container, and database again when called and refuses a key
      // already bound, and the identity and its agreement below are read with
      // no wait between them and the registration that carries them.
      const deviceDescriptor = await detectDeviceDescriptor();
      const identitySnapshot = tearleads.identity.snapshot;
      const response = await registerWithAgreement(
        tearleads,
        legalTerms.agreedVersionFor(tearleads.identity.signingFingerprint),
        registrationNames(peerLabel, options?.accountName ?? givenName),
        deviceDescriptor,
        { apiBaseUrl: hostConfig.apiBaseUrl, client: engineClient },
      );
      if (tearleads.identity.snapshot !== identitySnapshot) return false;
      if (!response || response === "awaiting-agreement") return false;
      if ("status" in response) {
        return signBackIn(
          tearleads,
          () => login({ addDevice: recovered }),
          identitySnapshot,
        );
      }

      return loginWithChallenge(response.challenge);
    },
    [
      canRegisterCurrentIdentity,
      detectDeviceDescriptor,
      engineClient,
      givenName,
      hostConfig.apiBaseUrl,
      legalTerms,
      login,
      loginWithChallenge,
      peerLabel,
      recovered,
      tearleads,
    ],
  );

  return {
    canRegisterCurrentIdentity,
    // The autopilot reads whether the device binds this key; without one
    // (outside a runtime), a registration asks. A key recovered from its
    // passphrase usually has an account, so the autopilot only signs it in,
    // but one created offline and never registered has none: Register asks
    // for it too, and a key that does have one signs in on the duplicate.
    legalTermsRequired:
      agreedVersion === null &&
      (recovered || legalTermsRequirement !== "not-required"),
    registerCurrentIdentity,
  };
}
