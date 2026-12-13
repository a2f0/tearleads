import {
  type TwoFactorAnswer,
  TwoFactorRequestError,
} from "@tearleads/client-sdk";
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
import { useOptionalEngineHost } from "../../../providers/engine/EngineProvider";
import {
  beginEngineTwoFactorSetup,
  disableEngineTwoFactor,
  enableEngineTwoFactor,
  getEngineTwoFactorStatus,
  regenerateEngineTwoFactorRecoveryCodes,
} from "../../../providers/engine/engineDevicesAndTwoFactor";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import {
  INITIAL_TWO_FACTOR_PANEL_STATE,
  type TwoFactorPanelEvent,
  transitionTwoFactorPanel,
} from "./twoFactorPanelMachine";

export type TwoFactorAction = "disable" | "enable" | "regenerate" | "setup";

const REFUSALS: Readonly<Record<string, string>> = {
  [TWO_FACTOR_ERROR_CODES.invalidCode]: "That code did not match. Try again.",
  [TWO_FACTOR_ERROR_CODES.locked]:
    "Too many incorrect codes. Wait 15 minutes, then try again.",
  [TWO_FACTOR_ERROR_CODES.rootKeyRequired]:
    "Turning on two-factor authentication requires a device with your recovery phrase.",
  [TWO_FACTOR_ERROR_CODES.setupMissing]:
    "Setup expired. Start again to get a new key.",
};

function describeTwoFactorFailure(error: unknown): string {
  if (error instanceof TwoFactorRequestError) {
    return (error.code && REFUSALS[error.code]) ?? error.message;
  }
  return "Could not reach the server. Try again.";
}

function buildTwoFactorPanelActions(input: {
  readonly dispatch: Dispatch<TwoFactorPanelEvent>;
  readonly engineClient:
    | NonNullable<ReturnType<typeof useOptionalEngineHost>>["client"]
    | null;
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
  const { twoFactor } = tearleads;
  return {
    beginSetup: () =>
      run("setup", async (isCurrent) => {
        setupChallengeRef.current = "";
        if (engineClient) {
          const res = await beginEngineTwoFactorSetup(engineClient, tearleads);
          if (isCurrent()) {
            setupChallengeRef.current = res.setupChallenge;
          }
          return { setup: res.setup, type: "setup-started" };
        }
        return {
          setup: await twoFactor.beginSetup(),
          type: "setup-started",
        };
      }),
    cancelSetup: () => {
      setupChallengeRef.current = "";
      setError(null);
      dispatch({ type: "setup-cancelled" });
    },
    disable: (answer: TwoFactorAnswer) =>
      run("disable", async () => {
        if (engineClient) {
          await disableEngineTwoFactor(engineClient, answer);
        } else {
          await twoFactor.disable(answer);
        }
        return { type: "disabled" };
      }),
    enable: (code: string, rememberDevice: boolean) =>
      run("enable", async () => ({
        recoveryCodes: engineClient
          ? await enableEngineTwoFactor(engineClient, tearleads, {
              code,
              rememberDevice,
              setupChallenge: setupChallengeRef.current,
            })
          : await twoFactor.enable(code, { rememberDevice }),
        type: "codes-issued",
      })),
    regenerate: (answer: TwoFactorAnswer) =>
      run("regenerate", async () => ({
        recoveryCodes: engineClient
          ? await regenerateEngineTwoFactorRecoveryCodes(engineClient, answer)
          : await twoFactor.regenerateRecoveryCodes(answer),
        type: "codes-issued",
      })),
  };
}

/**
 * Drives the Two-Factor panel. Each request is tagged, so a slower answer to
 * an earlier request never overwrites a later one's outcome.
 */
export function useTwoFactorPanel() {
  const tearleads = useTearleads();
  const engineClient = useOptionalEngineHost()?.client ?? null;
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
    try {
      const current = engineClient
        ? await getEngineTwoFactorStatus(engineClient)
        : await tearleads.twoFactor.status();
      if (tag === latest.current) dispatch({ current, type: "loaded" });
    } catch (caught) {
      if (tag !== latest.current) return;
      dispatch({ message: describeTwoFactorFailure(caught), type: "failed" });
    }
  }, [engineClient, tearleads]);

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
    acknowledgeCodes: load,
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
