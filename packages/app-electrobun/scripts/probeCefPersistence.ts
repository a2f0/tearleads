import { ELECTROBUN_NATIVE_BRIDGE_GLOBAL_KEY } from "../src/nativeBridgeProtocol";
import {
  openSystemMonitorExpression,
  submitFirstIdentityExpression,
} from "./cefMonitorExpression";
import { RETIRED_WEBVIEW_FALLBACK_ASSETS } from "./retiredFallbackAssets";

const devtoolsUrl = "http://127.0.0.1:9222/json";
const startupTimeoutMs = 45_000;

interface DevToolsTarget {
  readonly type: string;
  readonly url?: string;
  readonly webSocketDebuggerUrl?: string;
}

interface StorageSnapshot {
  readonly body: string;
  readonly databaseName: string | null;
  readonly hostTransportPort?: number;
  readonly nativeStorage: boolean;
  readonly pathname: string;
  readonly registry: string | null;
  readonly rootChildren: number;
  readonly timeOrigin: number;
  readonly userAgent: string;
}

interface PersistentState {
  readonly databaseName: string;
  readonly registry: string;
}

const storageSnapshotExpression = [
  "(async () => {",
  "  const body = document.body.innerText;",
  "  const registryKey = Object.keys(localStorage).find((key) =>",
  "    key.startsWith('tearleads.local-identity-registry:')",
  "  );",
  "  const databaseMatch = body.match(",
  "    /Initializing database: (\\S+) \\(persistent OPFS\\)/",
  "  );",
  "  return {",
  "    body,",
  "    databaseName: databaseMatch?.[1] ?? null,",
  // Injected by the pinned native core; fail closed if an upgrade removes it.
  // https://github.com/blackboardsh/electrobun/blob/v2.0.4/package/src/core/main.zig#L1632
  "    hostTransportPort: window.__electrobunHostSocketPort,",
  `    nativeStorage: Reflect.get(window, ${JSON.stringify(ELECTROBUN_NATIVE_BRIDGE_GLOBAL_KEY)})?.nativeStorage === true,`,
  "    pathname: location.pathname,",
  "    registry: registryKey ? localStorage.getItem(registryKey) : null,",
  "    rootChildren: document.getElementById('root')?.children.length ?? 0,",
  "    timeOrigin: performance.timeOrigin,",
  "    userAgent: navigator.userAgent,",
  "  };",
  "})()",
].join("\n");

function delay(milliseconds: number): Promise<void> {
  return Bun.sleep(milliseconds);
}

async function evaluate<T>(
  webSocketDebuggerUrl: string,
  expression: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const socket = new WebSocket(webSocketDebuggerUrl);
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error("Timed out waiting for a DevTools evaluation."));
    }, 10_000);

    socket.addEventListener("open", () => {
      socket.send(
        JSON.stringify({
          id: 1,
          method: "Runtime.evaluate",
          params: { awaitPromise: true, expression, returnByValue: true },
        }),
      );
    });
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id !== 1) return;

      clearTimeout(timer);
      socket.close();
      if (message.error || message.result?.exceptionDetails) {
        reject(
          new Error(
            JSON.stringify(message.error ?? message.result.exceptionDetails),
          ),
        );
        return;
      }
      resolve(message.result.result.value as T);
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("Could not connect to the CEF DevTools endpoint."));
    });
  });
}

async function readTargets(): Promise<readonly DevToolsTarget[]> {
  const response = await fetch(devtoolsUrl);
  if (!response.ok) {
    throw new Error(`CEF DevTools returned HTTP ${String(response.status)}.`);
  }
  return (await response.json()) as readonly DevToolsTarget[];
}

async function readPageTarget(): Promise<DevToolsTarget | undefined> {
  return (await readTargets()).find(
    (target) =>
      target.type === "page" &&
      target.url?.startsWith("http://127.0.0.1:") === true &&
      target.webSocketDebuggerUrl !== undefined,
  );
}

async function readReadySnapshot(
  reopen: boolean,
  excludedTimeOrigins: ReadonlySet<number> = new Set(),
  expectedPathname?: string,
): Promise<StorageSnapshot> {
  const deadline = Date.now() + startupTimeoutMs;
  let openMonitor = reopen;
  let lastSnapshot: StorageSnapshot | null = null;
  let lastError: unknown = null;

  while (Date.now() < deadline) {
    try {
      const page = await readPageTarget();
      if (!page?.webSocketDebuggerUrl) {
        await delay(200);
        continue;
      }

      if (openMonitor) {
        await evaluate<undefined>(
          page.webSocketDebuggerUrl,
          openSystemMonitorExpression,
        );
      } else {
        openMonitor = await evaluate<boolean>(
          page.webSocketDebuggerUrl,
          submitFirstIdentityExpression,
        );
      }
      lastSnapshot = await evaluate<StorageSnapshot>(
        page.webSocketDebuggerUrl,
        storageSnapshotExpression,
      );

      const initialized = lastSnapshot.body.includes(
        "Database initialized successfully:",
      );
      const identityReady = reopen
        ? lastSnapshot.body.includes("Local identity key package restored")
        : lastSnapshot.body.includes("Local identity key package persisted");
      const priorSchema = reopen
        ? /Database characteristics \(pre-schema\): [1-9]\d* table\(s\), [1-9]\d* row\(s\) total/.test(
            lastSnapshot.body,
          )
        : true;

      if (
        initialized &&
        identityReady &&
        priorSchema &&
        lastSnapshot.databaseName &&
        lastSnapshot.registry &&
        lastSnapshot.rootChildren > 0 &&
        !excludedTimeOrigins.has(lastSnapshot.timeOrigin) &&
        (expectedPathname === undefined ||
          lastSnapshot.pathname === expectedPathname)
      ) {
        return lastSnapshot;
      }
    } catch (error) {
      lastError = error;
    }
    await delay(250);
  }

  throw new Error(
    "Electrobun did not reach a ready persistent state.\n" +
      (lastSnapshot?.body ?? "No renderer snapshot was available.") +
      "\nLast error: " +
      String(lastError),
  );
}

function toPersistentState(snapshot: StorageSnapshot): PersistentState {
  const { TEARLEADS_TEST_BLOCKED_RPC_PORT: blockedPort } = process.env;
  if (blockedPort !== undefined) {
    const blockedPortNumber = Number(blockedPort);
    if (
      !Number.isInteger(blockedPortNumber) ||
      blockedPortNumber < 1 ||
      blockedPortNumber >= 65_535
    ) {
      throw new Error(`Invalid blocked host transport port: ${blockedPort}.`);
    }
    const selectedPort = snapshot.hostTransportPort;
    if (
      !Number.isInteger(selectedPort) ||
      selectedPort === undefined ||
      selectedPort <= blockedPortNumber ||
      selectedPort > 65_535
    ) {
      throw new Error(
        `Expected a host transport port after ${blockedPort}; got ${String(selectedPort)}.`,
      );
    }
    console.error(`CEF uses host transport port ${String(selectedPort)}.`);
  }
  if (!snapshot.nativeStorage) {
    throw new Error("Electrobun did not enable the native Rust SQLite bridge.");
  }
  if (!snapshot.databaseName || !snapshot.registry) {
    throw new Error("The ready snapshot omitted persistent identity state.");
  }
  if (!snapshot.userAgent.includes("Chrome/")) {
    throw new Error(
      `The renderer did not report a Chromium user agent: ${snapshot.userAgent}`,
    );
  }
  return {
    databaseName: snapshot.databaseName,
    registry: snapshot.registry,
  };
}

// Navigates to a nested route via a full-document navigation and then steps
// back through history so the probe verifies that the native Rust SQLite bridge
// reopens the same encrypted database cleanly across process restart,
// nested-route navigation, and back/forward-cache restore reload (without
// depending on retired OPFS worker eviction).
const nestedRoutePath = "/app/contacts";
const nestedRouteNavigationExpression = `setTimeout(() => location.assign(${JSON.stringify(nestedRoutePath)}), 100);
undefined`;
const historyBackExpression = `setTimeout(() => history.back(), 100);
undefined`;

async function assertRetiredFallbackAssetsAbsent(): Promise<void> {
  const page = await readPageTarget();
  if (!page?.webSocketDebuggerUrl) {
    throw new Error("No CEF page target available to verify retired assets.");
  }
  const statuses = await evaluate<Record<string, number>>(
    page.webSocketDebuggerUrl,
    `Promise.all(${JSON.stringify(RETIRED_WEBVIEW_FALLBACK_ASSETS)}.map(async (asset) => [asset, (await fetch("/" + asset)).status])).then(Object.fromEntries)`,
  );
  for (const asset of RETIRED_WEBVIEW_FALLBACK_ASSETS) {
    const status = statuses[asset];
    if (status !== 404) {
      throw new Error(
        `Retired WebView fallback asset /${asset} returned HTTP ${String(status)}; expected 404.`,
      );
    }
  }
}

function assertMatchesFirstState(
  current: PersistentState,
  first: PersistentState,
): void {
  if (current.registry !== first.registry) {
    throw new Error("The encrypted local identity registry changed.");
  }
  if (current.databaseName !== first.databaseName) {
    throw new Error("Electrobun reopened a different identity database.");
  }
}

async function main(): Promise<void> {
  const mode = Bun.argv[2];
  if (mode !== "first" && mode !== "reopen") {
    throw new Error("Usage: probeCefPersistence.ts <first|reopen> [state]");
  }

  if (mode === "first") {
    const current = toPersistentState(await readReadySnapshot(false));
    await assertRetiredFallbackAssetsAbsent();
    console.log(JSON.stringify(current));
    return;
  }

  const statePath = Bun.argv[3];
  if (!statePath) {
    throw new Error("The reopen probe requires the first-launch state path.");
  }
  const first = (await Bun.file(statePath).json()) as PersistentState;

  const initialSnapshot = await readReadySnapshot(true);
  assertMatchesFirstState(toPersistentState(initialSnapshot), first);

  const pageBeforeNav = await readPageTarget();
  if (!pageBeforeNav?.webSocketDebuggerUrl) {
    throw new Error("No CEF page to navigate.");
  }
  await evaluate<undefined>(
    pageBeforeNav.webSocketDebuggerUrl,
    nestedRouteNavigationExpression,
  );
  const navigatedSnapshot = await readReadySnapshot(
    true,
    new Set([initialSnapshot.timeOrigin]),
    nestedRoutePath,
  );
  assertMatchesFirstState(toPersistentState(navigatedSnapshot), first);

  const pageBeforeBack = await readPageTarget();
  if (!pageBeforeBack?.webSocketDebuggerUrl) {
    throw new Error("No navigated CEF page to step back from.");
  }
  await evaluate<undefined>(
    pageBeforeBack.webSocketDebuggerUrl,
    historyBackExpression,
  );
  const backSnapshot = await readReadySnapshot(
    true,
    new Set([initialSnapshot.timeOrigin, navigatedSnapshot.timeOrigin]),
    initialSnapshot.pathname,
  );
  const current = toPersistentState(backSnapshot);
  assertMatchesFirstState(current, first);
  await assertRetiredFallbackAssetsAbsent();

  console.log(
    `Electrobun reopened ${current.databaseName} from native Rust SQLite after restart, navigation to ${nestedRoutePath}, and back navigation to ${initialSnapshot.pathname}.`,
  );
}

await main();
