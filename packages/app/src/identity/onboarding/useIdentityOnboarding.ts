import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useAppHostConfig } from "../../providers/host/AppHostConfigProvider";
import { sealNewAccountName } from "../../providers/identity/accountNamingPersistence";
import { useIdentity } from "../../providers/identity/IdentityProvider";
import { useLocalKeyringLock } from "../../providers/local-keyring/LocalKeyringLockProvider";
import { useTearleads } from "../../providers/sdk/TearleadsProvider";
import { normalizeAccountName } from "./accountNamingMachine";
import {
  type IdentityOnboardingState,
  INITIAL_ONBOARDING,
  type OnboardingEvent,
  type OnboardingForm,
  type OnboardingNavigation,
  transitionIdentityOnboarding,
} from "./identityOnboardingMachine";
import { useLegalTermsAgreement } from "./legalTermsAgreement";

export interface IdentityOnboarding {
  readonly state: IdentityOnboardingState;
  /** Records agreement to the legal terms, then asks for the new name. */
  readonly agreeToTerms: () => void;
  /** Records that the new identity's recovery key is backed up. */
  readonly confirmBackup: () => void;
  /** Exits device pairing after the new device has signed in. */
  readonly completePairing: () => void;
  readonly navigate: (phase: OnboardingNavigation) => void;
  readonly submit: (form: OnboardingForm, value: string) => void;
}

const FAILURE_MESSAGE = {
  "naming-account": "Could not create your identity. Try again.",
  "entering-passphrase":
    "Could not restore your identity. Check your recovery passphrase and try again.",
} as const;

/**
 * An operation in flight, an active device pairing, or a created identity
 * awaiting its backup keeps onboarding on screen after the new key has made it
 * unavailable.
 */
function holdsOnboarding(state: IdentityOnboardingState): boolean {
  return (
    "request" in state ||
    state.status === "confirming-backup" ||
    state.status === "pairing-device"
  );
}

function useOnboardingTransitions() {
  const [state, setState] =
    useState<IdentityOnboardingState>(INITIAL_ONBOARDING);
  // All open surfaces share one request, including submits before React commits.
  const current = useRef<IdentityOnboardingState | null>(state);
  useLayoutEffect(() => {
    current.current = INITIAL_ONBOARDING;
    setState(INITIAL_ONBOARDING);
    return () => {
      current.current = null;
    };
  }, []);
  const isCurrent = useCallback((request: symbol) => {
    const active = current.current;
    return active !== null && "request" in active && active.request === request;
  }, []);
  const send = useCallback((event: OnboardingEvent) => {
    if (!current.current) return;
    const next = transitionIdentityOnboarding(current.current, event);
    if (next !== current.current) {
      current.current = next;
      setState(next);
    }
  }, []);
  const confirmBackup = useCallback(
    () => send({ type: "confirm-backup" }),
    [send],
  );
  const completePairing = useCallback(() => send({ type: "paired" }), [send]);
  const legalTerms = useLegalTermsAgreement();
  const { agree } = legalTerms;
  const agreeToTerms = useCallback(() => {
    agree();
    send({ type: "terms-agreed" });
  }, [agree, send]);
  // Creating an identity asks for agreement first, unless this page has it.
  const agreed = legalTerms.agreedVersion !== null;
  const nextPhase = useCallback(
    (phase: OnboardingNavigation): OnboardingNavigation =>
      phase === "naming-account" && !agreed ? "accepting-terms" : phase,
    [agreed],
  );
  return {
    agreeToTerms,
    completePairing,
    confirmBackup,
    isCurrent,
    nextPhase,
    send,
    state,
  };
}

function runOnboardingOperation(input: {
  readonly createLocalKeyring: ReturnType<
    typeof useLocalKeyringLock
  >["createLocalKeyring"];
  readonly form: OnboardingForm;
  readonly generateKey: ReturnType<typeof useIdentity>["generateKey"];
  readonly isCurrent: (request: symbol) => boolean;
  readonly localIdentityNamespace: string | null;
  readonly onNamed: (fingerprint: string, name: string) => void;
  readonly onRecovered: (fingerprint: string) => void;
  readonly request: symbol;
  readonly restoreSeedPhrase: ReturnType<
    typeof useIdentity
  >["restoreSeedPhrase"];
  readonly sdk: ReturnType<typeof useTearleads>;
  readonly value: string;
}): Promise<void> {
  if (input.form === "entering-passphrase") {
    return input.restoreSeedPhrase(input.value).then(() => {
      if (!input.isCurrent(input.request)) return;
      const fingerprint = input.sdk.identity.signingFingerprint;
      if (fingerprint) input.onRecovered(fingerprint);
    });
  }
  return input
    .generateKey({
      beforePersist: async (signingFingerprint) => {
        await sealNewAccountName({
          createLocalKeyring: input.createLocalKeyring,
          name: input.value,
          namespace: input.localIdentityNamespace,
          signingFingerprint,
        });
        if (input.isCurrent(input.request)) {
          input.onNamed(signingFingerprint, input.value);
        }
      },
    })
    .then((created) => {
      if (!created) throw new Error("Creation failed");
    });
}

function useOnboardingSubmit(input: {
  readonly available: boolean;
  readonly isCurrent: (request: symbol) => boolean;
  readonly onNamed: (fingerprint: string, name: string) => void;
  readonly onRecovered: (fingerprint: string) => void;
  readonly send: (event: OnboardingEvent) => void;
}) {
  const { available, isCurrent, onNamed, onRecovered, send } = input;
  const sdk = useTearleads();
  const { localIdentityNamespace } = useAppHostConfig();
  const { createLocalKeyring } = useLocalKeyringLock();
  const { generateKey, restoreSeedPhrase } = useIdentity();
  return useCallback(
    (form: OnboardingForm, value: string) => {
      const normalized =
        form === "naming-account" ? normalizeAccountName(value) : value.trim();
      if (!available || !normalized) return;
      const request = Symbol();
      send({ type: "submit", form, request });
      if (!isCurrent(request)) return;
      void runOnboardingOperation({
        createLocalKeyring,
        form,
        generateKey,
        isCurrent,
        localIdentityNamespace: localIdentityNamespace ?? null,
        onNamed,
        onRecovered,
        request,
        restoreSeedPhrase,
        sdk,
        value: normalized,
      }).then(
        () => send({ type: "finish", request }),
        () => send({ type: "finish", request, error: FAILURE_MESSAGE[form] }),
      );
    },
    [
      available,
      createLocalKeyring,
      generateKey,
      isCurrent,
      localIdentityNamespace,
      onNamed,
      onRecovered,
      sdk,
      restoreSeedPhrase,
      send,
    ],
  );
}

export function useIdentityOnboarding(
  enabled: boolean,
  onNamed: (fingerprint: string, name: string) => void,
  onRecovered: (fingerprint: string) => void,
): IdentityOnboarding | null {
  const { isLocked } = useLocalKeyringLock();
  const {
    identityDestroyed,
    identityTransitionInFlight,
    localIdentityRestoreSettled,
    signingFingerprint,
  } = useIdentity();
  const available =
    enabled &&
    !isLocked &&
    localIdentityRestoreSettled &&
    !identityDestroyed &&
    !identityTransitionInFlight &&
    signingFingerprint === null;
  const {
    agreeToTerms,
    completePairing,
    confirmBackup,
    isCurrent,
    nextPhase,
    send,
    state,
  } = useOnboardingTransitions();
  // Pairing signs in before its promise settles, which can unmount the pairing
  // panel ahead of its callback. Leave `pairing-device` as soon as the paired
  // identity is settled so a later logout never re-enters onboarding.
  useEffect(() => {
    if (
      state.status === "pairing-device" &&
      signingFingerprint !== null &&
      !identityTransitionInFlight
    ) {
      send({ type: "paired" });
    }
  }, [identityTransitionInFlight, send, signingFingerprint, state.status]);
  const navigate = useCallback(
    (phase: OnboardingNavigation) => {
      if (available) send({ type: "navigate", phase: nextPhase(phase) });
    },
    [available, nextPhase, send],
  );
  const submit = useOnboardingSubmit({
    available,
    isCurrent,
    onNamed,
    onRecovered,
    send,
  });
  const visible = available || (holdsOnboarding(state) && enabled && !isLocked);
  return useMemo(
    () =>
      visible
        ? {
            agreeToTerms,
            completePairing,
            confirmBackup,
            navigate,
            state,
            submit,
          }
        : null,
    [
      agreeToTerms,
      completePairing,
      confirmBackup,
      navigate,
      state,
      submit,
      visible,
    ],
  );
}
