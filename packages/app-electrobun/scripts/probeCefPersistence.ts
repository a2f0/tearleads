import { ELECTROBUN_NATIVE_BRIDGE_GLOBAL_KEY } from "../src/nativeBridgeProtocol";
import {
  openSystemMonitorExpression,
  submitFirstIdentityExpression,
} from "./cefMonitorExpression";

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
  previousTimeOrigin?: number,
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
        lastSnapshot.timeOrigin !== previousTimeOrigin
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

// Navigates to a nested route the way an in-app link does. CEF stores the
// outgoing page in the back/forward cache, frozen with its SQLite worker, and
// that worker can still hold the database's OPFS access handles; the next
// page's runtime evicts it (#2859), so the database must still reopen. The
// probe requires that the outgoing page was cached, since otherwise it would not
// exercise that eviction. A frozen worker that kept its handles was rare (about
// 3% of runs before the eviction), so one run cannot show the eviction is needed;
// the regression shows up as this probe failing to reopen the database.
const pageHidePersistedKey = "tearleads.probe.pagehide-persisted";
const nestedRouteNavigationExpression = `addEventListener('pagehide', (event) => sessionStorage.setItem(${JSON.stringify(pageHidePersistedKey)}, String(event.persisted)));
setTimeout(() => location.assign('/app/contacts'), 100);
undefined`;

async function assertOutgoingPageCached(): Promise<void> {
  const page = await readPageTarget();
  if (!page?.webSocketDebuggerUrl) throw new Error("No navigated CEF page.");
  const persisted = await evaluate<string | null>(
    page.webSocketDebuggerUrl,
    `sessionStorage.getItem(${JSON.stringify(pageHidePersistedKey)})`,
  );
  if (persisted !== "true") {
    throw new Error(
      `The navigated page's predecessor reported pagehide persisted=${String(persisted)}; the probe must leave it in the back/forward cache to exercise its eviction.`,
    );
  }
}

async function main(): Promise<void> {
  const mode = Bun.argv[2];
  if (mode !== "first" && mode !== "reopen") {
    throw new Error("Usage: probeCefPersistence.ts <first|reopen> [state]");
  }

  let previousTimeOrigin: number | undefined;
  if (mode === "reopen") {
    previousTimeOrigin = (await readReadySnapshot(true)).timeOrigin;
    const page = await readPageTarget();
    if (!page?.webSocketDebuggerUrl) {
      throw new Error("No CEF page to navigate.");
    }
    await evaluate<undefined>(
      page.webSocketDebuggerUrl,
      nestedRouteNavigationExpression,
    );
  }
  const current = toPersistentState(
    await readReadySnapshot(mode === "reopen", previousTimeOrigin),
  );
  if (mode === "reopen") {
    await assertOutgoingPageCached();
  }
  if (mode === "first") {
    console.log(JSON.stringify(current));
    return;
  }

  const statePath = Bun.argv[3];
  if (!statePath) {
    throw new Error("The reopen probe requires the first-launch state path.");
  }
  const first = (await Bun.file(statePath).json()) as PersistentState;
  if (current.registry !== first.registry) {
    throw new Error("The encrypted local identity registry changed.");
  }
  if (current.databaseName !== first.databaseName) {
    throw new Error("Electrobun reopened a different identity database.");
  }
  console.log(
    `Electrobun reopened ${current.databaseName} from native Rust SQLite after restart and a nested-route navigation that cached the outgoing page.`,
  );
}

await main();
