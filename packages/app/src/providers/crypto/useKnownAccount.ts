import type { EngineClient } from "@tearleads/client-sdk";
import { readEngineBoundUserId } from "@tearleads/client-sdk/engine-workflows";
import { useEffect, useMemo, useState } from "react";
import { startRetriedEngineRead } from "../engine/retriedEngineRead";
import { useEngineDeviceEnrollment } from "../engine/useEngineDeviceEnrollment";
import { useIdentity } from "../identity/IdentityProvider";
import { useTearleads } from "../sdk/TearleadsProvider";
import { useTearleadsStoreSnapshot } from "../sdk/useTearleadsSubscription";

/**
 * What the database of a signed-out install that holds the root key says of the
 * identity's account. It is `unknown` where nobody asks, and after a read that
 * failed until a later one answers. An install that needs its account's sign-in
 * to finish bootstrap does not sign in by itself until then.
 */
export type AccountBinding =
  | { readonly status: "unknown" }
  | { readonly status: "reading" }
  | { readonly status: "unbound" }
  | { readonly status: "bound"; readonly userId: string };

const UNKNOWN: AccountBinding = { status: "unknown" };
const READING: AccountBinding = { status: "reading" };

function useAccountBinding(
  engineClient: EngineClient | null,
  apiBaseUrl: string,
  signingFingerprint: string | null,
): AccountBinding {
  const question = useMemo(
    () =>
      engineClient && signingFingerprint
        ? { apiBaseUrl, engineClient, signingFingerprint }
        : null,
    [apiBaseUrl, engineClient, signingFingerprint],
  );
  const [answer, setAnswer] = useState<{
    readonly binding: AccountBinding;
    readonly question: object;
  } | null>(null);
  useEffect(() => {
    if (!question) return undefined;
    const { stop } = startRetriedEngineRead({
      engineClient: question.engineClient,
      onAnswer: (userId) =>
        setAnswer({
          binding:
            userId === null
              ? { status: "unbound" }
              : { status: "bound", userId },
          question,
        }),
      // What was read before another engine took over still holds.
      onFailure: () =>
        setAnswer((last) =>
          last?.question === question ? last : { binding: UNKNOWN, question },
        ),
      read: () =>
        readEngineBoundUserId(
          question.engineClient,
          question.apiBaseUrl,
          question.signingFingerprint,
        ),
    });
    return stop;
  }, [question]);
  if (!question) return UNKNOWN;
  // The render that brings another identity still holds the last one's answer.
  return answer?.question === question ? answer.binding : READING;
}

/** What a signed-out install that holds the root key knows of its account. */
export interface KnownAccount {
  /**
   * Once `bound`, nothing is left to register, and the key only signs back in.
   */
  readonly accountBinding: AccountBinding["status"];
  /**
   * It knows its account, from its session or its database, and has no device
   * keys for it, so that the page offers to add it at once and not only after a
   * sign-in was refused.
   */
  readonly lacksDeviceKeys: boolean;
}

/** An install without the root key can neither register nor add itself. */
export function useKnownAccount(
  engineClient: EngineClient | null,
  apiBaseUrl: string,
): KnownAccount {
  const { signingFingerprint, signingKeyPair } = useIdentity();
  const session = useTearleadsStoreSnapshot(useTearleads().session);
  const canAddItself = !session.isAuthenticated && signingKeyPair !== null;
  const binding = useAccountBinding(
    canAddItself ? engineClient : null,
    apiBaseUrl,
    signingFingerprint,
  );
  const boundUserId = binding.status === "bound" ? binding.userId : null;
  const userId = session.userId ?? boundUserId;
  const enabled = canAddItself && engineClient !== null && userId !== null;
  const { enrollment, loaded } = useEngineDeviceEnrollment({
    apiBaseUrl,
    enabled,
    engineClient,
    userId,
  });
  const accountBinding = binding.status;
  const lacksDeviceKeys = enabled && loaded && enrollment === null;
  return useMemo(
    () => ({ accountBinding, lacksDeviceKeys }),
    [accountBinding, lacksDeviceKeys],
  );
}
