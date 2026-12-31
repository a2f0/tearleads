// First, so an opt-in ML-DSA stand-in replaces signing before anything loads
// @tearleads/crypto. A no-op unless TEARLEADS_TEST_FAST_SIGNATURES=1.
import "@tearleads/crypto/fast-signatures-test-fixtures";
import { afterAll, afterEach } from "bun:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { resolveNativeLibraryPath } from "@tearleads/core/native";
import {
  assertBuiltWorkspaceDepsFresh as assertBuiltWorkspaceDepsFreshGuard,
  assertNativeCoreLibraryFresh,
  resetContainerManifestRegistry,
} from "@tearleads/test-utils";
import { agreeToLegalTermsForTests } from "./src/identity/onboarding/legalTermsAgreement";
import { installCompactDomInspect } from "./test/helpers/compactDomInspect";
import {
  cleanUpTestEngineVaults,
  takeTestEngineVaultMisuses,
} from "./test/helpers/engine/testEngineVaultHooks";
import { takeUnhandledRequests } from "./test/helpers/unhandledRequests";

const REPO_PACKAGES_DIR = fileURLToPath(new URL("..", import.meta.url));

// Workspace deps the app suite imports through their *built* `dist` (their
// package exports resolve to dist, never source).
const BUILT_WORKSPACE_DEPS = [
  {
    dir: join(REPO_PACKAGES_DIR, "client-sdk"),
    name: "@tearleads/client-sdk",
  },
] as const;

// turbo's `test` task depends on `^build`, so the canonical paths — `turbo run
// test` (behind `check` and CI) and dev servers — always rebuild dist first and
// this is a ~no-op stat walk. A cache hit counts too: turbo restores each output by
// writing a new file (archives carry no mtimes), so a CI checkout's sources are
// always older than dist restored after them. A raw `bun test` (especially a single-file run) bypasses
// turbo and does not, so fail fast with an actionable message instead of a
// baffling missing-export error mid-suite.
function assertBuiltWorkspaceDepsFresh(): void {
  assertBuiltWorkspaceDepsFreshGuard(BUILT_WORKSPACE_DEPS, {
    suiteName: "app test suite",
  });
}

// The engine tests run on @tearleads/core's native library and never fall
// back to the WASM engine, so refuse to start when it is missing or older than
// the Rust/Protobuf/ABI sources under packages/core.
function assertNativeCoreLibraryBuilt(): void {
  assertNativeCoreLibraryFresh({
    coreDir: join(REPO_PACKAGES_DIR, "core"),
    libraryPath: resolveNativeLibraryPath(),
    suiteName: "app test suite",
  });
}

assertBuiltWorkspaceDepsFresh();
assertNativeCoreLibraryBuilt();

// Every test starts at this address, whichever file ran before it.
const TEST_PAGE_URL = "http://localhost/";
GlobalRegistrator.register({ url: TEST_PAGE_URL });
installCompactDomInspect();

// Registration waits for agreement to the legal terms, so every suite runs as
// a person who has agreed, as anyone registering has. A suite about the
// agreement itself gives its runtime a fresh, unagreed store through
// LegalTermsAgreementContext.
agreeToLegalTermsForTests();

// happy-dom registers no ResizeObserver, while every production browser has
// one — so app code constructs it unguarded. A no-op observer keeps mount
// effects working; tests that exercise resize behavior install their own mock
// (which wins by assigning over this stub).
if (typeof globalThis.ResizeObserver === "undefined") {
  class NoopResizeObserver {
    disconnect(): void {}
    observe(): void {}
    unobserve(): void {}
  }
  globalThis.ResizeObserver =
    NoopResizeObserver as unknown as typeof ResizeObserver;
}

interface AppTestProcessState {
  hasLoadedApiRuntimeModule: boolean;
}

const appTestProcessState = globalThis as typeof globalThis & {
  __tearleadsAppTestProcessState?: AppTestProcessState;
};

appTestProcessState.__tearleadsAppTestProcessState ??= {
  hasLoadedApiRuntimeModule: false,
};
const currentAppTestProcessState =
  appTestProcessState.__tearleadsAppTestProcessState;

// A serial run calls a preload's afterAll once, after the last file. A
// `--parallel` worker (which sets BUN_TEST_WORKER_ID) calls it after every
// file, and without isolation the worker's next file reuses this module graph
// and its API runtime, so closing here would hand that file a closed PGlite.
// A worker ends with the run, which releases the in-memory database.
const runsAfterAllPerFile = "BUN_TEST_WORKER_ID" in process.env;

afterAll(async () => {
  if (
    runsAfterAllPerFile ||
    !currentAppTestProcessState.hasLoadedApiRuntimeModule
  ) {
    return;
  }

  const cleanupModuleUrl = new URL("../api/test/cleanup.ts", import.meta.url)
    .href;
  const { closeApiTestAdapters } = await import(cleanupModuleUrl);
  await closeApiTestAdapters();
});

// Bun shares one module graph across every test file in a run, so the
// container-mutation response fake's manifest registry must not carry one
// test's manifests into the next.
afterEach(() => {
  resetContainerManifestRegistry();
});

// The test files of a run share one window. An address that names a mini-app
// makes the next rendered App open it, so no test may leave one behind.
const testWindow = window as typeof window & {
  happyDOM: { setURL: (url: string) => void };
};
afterEach(() => {
  testWindow.happyDOM.setURL(TEST_PAGE_URL);
  testWindow.history.replaceState(null, "", TEST_PAGE_URL);
});

// A test engine vault refuses an open the native engine cannot give it: a
// second engine on an open vault, or an in-memory vault opened again. The app
// reports a failed engine open instead of throwing, so the refusal alone would
// let a test pass on an engine that never opened.
afterEach(() => {
  const misuses = takeTestEngineVaultMisuses();
  if (misuses.length > 0) {
    throw new Error(misuses.join("\n"));
  }
});

// Vault files live in a temporary directory that only a test hook can remove:
// `bun test` runs no `process` exit listener. This covers the files a failed
// test, or a suite without its own cleanup, leaves behind. A worker runs it
// after each file and a serial run after its last one.
afterAll(() => {
  cleanUpTestEngineVaults();
});

// An unmocked request only makes MSW log and reject the fetch, which the SDK
// turns into a non-fatal RequestFailure — so the suite goes green while the app
// under test is talking to nothing. This turns that into a failure.
//
// The check is run-scoped on purpose. Background sync is async and its fetch
// straddles the test boundary nondeterministically (two identical runs of
// Pane.identity.test.tsx recorded 10 then 7), so a per-test assertion would
// blame whichever test happened to be running. Asserting once, after every file,
// reports what went unmocked without pretending to know which test caused it.
// This must live in the preload: a module-scope afterAll in msw/server.ts would
// fire at the end of only the first file that imported it.
afterAll(() => {
  const unhandled = takeUnhandledRequests();
  if (unhandled.length === 0) {
    return;
  }

  const countsByRoute = new Map<string, number>();
  for (const entry of unhandled) {
    countsByRoute.set(entry, (countsByRoute.get(entry) ?? 0) + 1);
  }
  const counted = [...countsByRoute]
    .map(([route, count]) => `  ${route} (x${count})`)
    .sort();
  throw new Error(
    [
      `MSW intercepted ${unhandled.length} request(s) with no matching handler:`,
      ...counted,
      "",
      "The app treats a failed request as non-fatal, so these do not fail a test",
      "on their own. Add a handler to packages/app/test/helpers/msw/, or",
      "call useTestApiAppHandlers() to proxy the route to the real API runtime.",
    ].join("\n"),
  );
});

const broadcastChannelPrototype = globalThis.BroadcastChannel?.prototype;

if (broadcastChannelPrototype) {
  const addEventListener = broadcastChannelPrototype.addEventListener;
  broadcastChannelPrototype.addEventListener =
    function addEventListenerForHappyDom(
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: AddEventListenerOptions | boolean,
    ) {
      if (listener === null) {
        return;
      }

      try {
        return addEventListener.call(this, type, listener, options);
      } catch (error) {
        if (
          error instanceof TypeError &&
          options &&
          typeof options === "object" &&
          "signal" in options
        ) {
          return addEventListener.call(this, type, listener);
        }
        throw error;
      }
    };
}
