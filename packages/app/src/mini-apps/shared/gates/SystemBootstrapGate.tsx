import {
  useRegisteredWindowSidebar,
  useWindowSidebar,
} from "@tearleads/windowing";
import {
  type PropsWithChildren,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import {
  MiniAppButton,
  MiniAppRoot,
  MiniAppSidebar,
  MiniAppStatePanel,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import {
  type DatabaseContextValue,
  useDatabase,
} from "../../../providers/db/DatabaseProvider";
import { useSystemBootstrap } from "../../../providers/system-bootstrap/SystemBootstrapProvider";

/**
 * Whether the bootstrap panel should stand in for the app right now.
 *
 * This gate blocks an app from *opening* before its system containers exist. It
 * must not also close one that is already open.
 *
 * Bootstrap reports "not bootstrapping" both before its first run starts and
 * after it finishes, and the run cannot start until its inputs are ready — so on
 * a deep link the app renders during that pending window, gets replaced by the
 * panel the moment the run begins, and returns when it ends. That reads as a
 * flash of the app, then a spinner, then the app.
 *
 * Blocking on the pending window instead is not the fix: those inputs never
 * arrive at all for an unauthenticated or local-only session, so the panel would
 * be permanent. Once the app is on screen, let the run finish behind it — no
 * weaker than what already happens while the run is merely pending, and the same
 * reasoning the provider uses to let post-completion re-runs reconcile without
 * blanking an open mini-app.
 *
 * A hook rather than inline state so it can be tested without standing up (or
 * module-mocking) the bootstrap and window-sidebar providers around it.
 */
export function useSystemBootstrapBlocking(isBootstrapping: boolean): boolean {
  const hasRendered = useRef(false);
  const blocking = isBootstrapping && !hasRendered.current;

  // Latched in an effect rather than during render, so only a render that
  // actually committed counts as having shown the app. React may abandon a
  // concurrent render, and latching there would let a later run through on the
  // strength of a render the user never saw — waving past the one case this gate
  // exists to catch.
  useLayoutEffect(() => {
    if (!blocking) {
      hasRendered.current = true;
    }
  }, [blocking]);

  return blocking;
}

const SYSTEM_BOOTSTRAP_DESCRIPTION =
  "Creating your system folders and contact card. This takes a moment the first time.";
const RELOAD_PANELS = {
  "other-version": {
    description:
      "Another tab uses a different version. Close the other Tearleads tabs to continue here, or reload them all.",
    title: "Tearleads was updated.",
  },
  stopped: {
    description: "Reload this page to open your saved data again.",
    title: "The local database stopped.",
  },
} as const;
const WAITING_FOR_ANOTHER_TAB_TITLE = "Waiting for another tab";
const WAITING_FOR_ANOTHER_TAB_DESCRIPTION =
  "Another tab is restoring or updating your local database. Retrying automatically.";

/**
 * What replaces the app while the database cannot serve it, or `null`. An app
 * that is already open stays through a short wait for another tab. It does not
 * stay without an engine of its own version: it would take edits that go
 * nowhere.
 */
export function databaseBlock(
  status: DatabaseContextValue["status"],
  engineWait: DatabaseContextValue["engineWait"],
): "busy" | "failed" | keyof typeof RELOAD_PANELS | null {
  if (engineWait === "other-version") return engineWait;
  if (status === "error") return "failed";
  if (status === "ready" && engineWait === "busy") return null;
  return engineWait ?? null;
}

function DatabaseBlockPanel({
  block,
  retry,
}: {
  readonly block: Exclude<ReturnType<typeof databaseBlock>, "busy" | null>;
  readonly retry: () => void;
}) {
  if (block === "failed") {
    return (
      <MiniAppStatePanel
        title="Couldn't open the local database."
        description="Retry to open your saved data on this device."
      >
        <MiniAppButton onClick={retry}>Retry</MiniAppButton>
      </MiniAppStatePanel>
    );
  }
  return (
    <MiniAppStatePanel {...RELOAD_PANELS[block]}>
      <MiniAppButton onClick={() => window.location.reload()}>
        Reload
      </MiniAppButton>
    </MiniAppStatePanel>
  );
}

export function SystemBootstrapGate({
  children,
  message,
}: PropsWithChildren<{ readonly message: string }>) {
  const { isBootstrapping } = useSystemBootstrap();
  const { status, clearWorker, engineWait } = useDatabase();
  const block = databaseBlock(status, engineWait);
  const blockPanel = useMemo(
    () =>
      block !== null && block !== "busy" ? (
        <DatabaseBlockPanel block={block} retry={clearWorker} />
      ) : null,
    [block, clearWorker],
  );
  const { setSidebar } = useWindowSidebar();
  const sidebar = useMemo(
    () => (
      <MiniAppSidebar>
        {blockPanel ?? (
          <MiniAppStatus busy>
            {block === "busy" ? WAITING_FOR_ANOTHER_TAB_TITLE : message}...
          </MiniAppStatus>
        )}
      </MiniAppSidebar>
    ),
    [message, block, blockPanel],
  );
  const blocking = useSystemBootstrapBlocking(isBootstrapping);

  useRegisteredWindowSidebar({
    enabled: blocking || block !== null,
    setSidebar,
    sidebar,
  });

  if (blockPanel) return <MiniAppRoot>{blockPanel}</MiniAppRoot>;
  if (block === "busy") {
    return (
      <MiniAppRoot>
        <MiniAppStatePanel
          busy
          description={WAITING_FOR_ANOTHER_TAB_DESCRIPTION}
          title={WAITING_FOR_ANOTHER_TAB_TITLE}
        />
      </MiniAppRoot>
    );
  }
  if (blocking) {
    return (
      <MiniAppRoot>
        <MiniAppStatePanel
          busy
          description={SYSTEM_BOOTSTRAP_DESCRIPTION}
          title={message}
        />
      </MiniAppRoot>
    );
  }

  return children;
}
