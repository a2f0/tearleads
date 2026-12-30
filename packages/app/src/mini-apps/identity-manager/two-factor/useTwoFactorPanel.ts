import {
  type EngineClient,
  type TwoFactorAnswer,
  TwoFactorRequestError,
} from "@tearleads/client-sdk";
import {
  beginEngineTwoFactorSetup,
  disableEngineTwoFactor,
  enableEngineTwoFactor,
  getEngineTwoFactorStatus,
  regenerateEngineTwoFactorRecoveryCodes,
} from "@tearleads/client-sdk/engine-workflows";
import { TWO_FACTOR_ERROR_CODES } from "@tearleads/validators/response";
import {
  type Dispatch,
  type MutableRefObject,
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useIsIdentityEngineOpening } from "../../../providers/engine/useIsIdentityEngineOpening";
import { useOptionalAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { getOrCreateRecoveryCodesStore } from "../recovery-codes/useUnsavedRecoveryCodes";
import {
  INITIAL_TWO_FACTOR_PANEL_STATE,
  type TwoFactorPanelEvent,
  transitionTwoFactorPanel,
} from "./twoFactorPanelMachine";

export type TwoFactorAction = "disable" | "enable" | "regenerate" | "setup";

const ENGINE_UNAVAILABLE_MESSAGE =
  "Two-factor authentication requires the local engine. Try again once the engine is ready.";

const REFUSALS: Readonly<Record<string, string>> = {
  [TWO_FACTOR_ERROR_CODES.invalidCode]: "That code did not match. Try again.",
  [TWO_FACTOR_ERROR_CODES.locked]:
    "Too many incorrect codes. Wait 15 minutes, then try again.",
  [TWO_FACTOR_ERROR_CODES.rootKeyRequired]:
    "Turning on two-factor authentication requires a device with your recovery phrase.",
  [TWO_FACTOR_ERROR_CODES.setupMissing]:
    "Setup expired. Start again to get a new key.",
};

function requireEngineClient(engineClient: EngineClient | null): EngineClient {
  if (!engineClient) {
    throw new TwoFactorRequestError(ENGINE_UNAVAILABLE_MESSAGE, null, 0);
  }
  return engineClient;
}

function describeTwoFactorFailure(error: unknown): string {
  if (error instanceof TwoFactorRequestError) {
    return (error.code && REFUSALS[error.code]) ?? error.message;
  }
  return "Could not reach the server. Try again.";
}

function buildTwoFactorPanelActions(input: {
  readonly dispatch: Dispatch<TwoFactorPanelEvent>;
  readonly engineClient: EngineClient | null;
  readonly run: (
    action: TwoFactorAction,
    work: (isCurrent: () => boolean) => Promise<TwoFactorPanelEvent>,
  ) => Promise<boolean>;
  readonly setError: (message: string | null) => void;
  readonly setupChallengeRef: MutableRefObject<string>;
  readonly tearleads: ReturnType<typeof useTearleads>;
}) {
  const {
    dispatch,
    engineClient,
    run,
    setError,
    setupChallengeRef,
    tearleads,
  } = input;
  const codes = getOrCreateRecoveryCodesStore(tearleads);
  /** The codes replace this panel, which reads the status anew afterwards. */
  const issueCodes = (
    action: TwoFactorAction,
    request: () => Promise<readonly string[]>,
  ) =>
    run(action, async () => {
      await codes.issue(request);
      return { type: "load" };
    });
  return {
    beginSetup: () =>
      run("setup", async (isCurrent) => {
        setupChallengeRef.current = "";
        const res = await beginEngineTwoFactorSetup(
          requireEngineClient(engineClient),
          tearleads,
        );
        if (isCurrent()) {
          setupChallengeRef.current = res.setupChallenge;
        }
        return { setup: res.setup, type: "setup-started" };
      }),
    cancelSetup: () => {
      setupChallengeRef.current = "";
      setError(null);
      dispatch({ type: "setup-cancelled" });
    },
    disable: (answer: TwoFactorAnswer) =>
      run("disable", async () => {
        await codes.turnOff(() =>
          disableEngineTwoFactor(
            requireEngineClient(engineClient),
            tearleads,
            answer,
          ),
        );
        return { type: "disabled" };
      }),
    enable: (code: string, rememberDevice: boolean) =>
      issueCodes("enable", () =>
        enableEngineTwoFactor(requireEngineClient(engineClient), tearleads, {
          code,
          rememberDevice,
          setupChallenge: setupChallengeRef.current,
        }),
      ),
    regenerate: (answer: TwoFactorAnswer) =>
      issueCodes("regenerate", () =>
        regenerateEngineTwoFactorRecoveryCodes(
          requireEngineClient(engineClient),
          answer,
        ),
      ),
  };
}

/**
 * Drives the Two-Factor panel. Each request is tagged, so a slower answer to
 * an earlier request never overwrites a later one's outcome.
 */
export function useTwoFactorPanel() {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const engineOpening = useIsIdentityEngineOpening();
  const apiBaseUrl = useOptionalAppHostConfig()?.apiBaseUrl;
  const setupChallengeRef = useRef<string>("");
  const [state, dispatch] = useReducer(
    transitionTwoFactorPanel,
    INITIAL_TWO_FACTOR_PANEL_STATE,
  );
  const [busy, setBusy] = useState<TwoFactorAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);

  const load = useCallback(async () => {
    // A load supersedes any action in flight, whose result is then ignored.
    const tag = ++latest.current;
    setBusy(null);
    setError(null);
    dispatch({ type: "load" });
    // Still loading: this runs again once the engine has opened or failed.
    if (engineOpening) return;
    try {
      const current = await getEngineTwoFactorStatus(
        requireEngineClient(engineClient),
        { apiBaseUrl, tearleads },
      );
      if (tag === latest.current) dispatch({ current, type: "loaded" });
    } catch (caught) {
      if (tag !== latest.current) return;
      dispatch({ message: describeTwoFactorFailure(caught), type: "failed" });
    }
  }, [apiBaseUrl, engineClient, engineOpening, tearleads]);

  useEffect(() => {
    setupChallengeRef.current = "";
    void load();
  }, [load]);

  const run = useCallback(
    async (
      action: TwoFactorAction,
      work: (isCurrent: () => boolean) => Promise<TwoFactorPanelEvent>,
    ): Promise<boolean> => {
      const tag = ++latest.current;
      const isCurrent = () => tag === latest.current;
      setBusy(action);
      setError(null);
      try {
        const event = await work(isCurrent);
        if (!isCurrent()) return false;
        dispatch(event);
        return true;
      } catch (caught) {
        if (isCurrent()) setError(describeTwoFactorFailure(caught));
        return false;
      } finally {
        if (isCurrent()) setBusy(null);
      }
    },
    [],
  );

  return {
    ...buildTwoFactorPanelActions({
      dispatch,
      engineClient,
      run,
      setError,
      setupChallengeRef,
      tearleads,
    }),
    busy,
    error,
    retry: load,
    state,
  };
}

export type TwoFactorPanel = ReturnType<typeof useTwoFactorPanel>;
