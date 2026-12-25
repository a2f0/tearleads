import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import {
  bindEngineKeyRotation,
  bindEngineSessionRenewal,
  bindEngineSessionRoot,
} from "@tearleads/client-sdk/engine-workflows";
import {
  createEngineDevicesFacade,
  createEngineRuntimeFacade,
  createEngineSessionFacade,
  createEngineTwoFactorFacade,
  createEngineUserIdentitiesFacade,
} from "./engineDeviceAuthFacade";
import { createEngineDataFacades } from "./engineDeviceDataFacade";
import {
  createDeviceRuntimeShell,
  createDeviceStorage,
  openDeviceEngineClient,
  shellByClient,
} from "./engineDeviceHost";
import { createEngineOrganizationsFacade } from "./engineDeviceOrgFacade";
import { setEngineSyncOnline } from "./engineDeviceSyncControl";
import type {
  EngineAuthFacadeDeps,
  EngineDeviceStorage,
} from "./engineDeviceTypes";
import { DeviceTransport } from "./transport";

// Shorten idle key-rotation timers in opt-in key-rotation scenarios while
// keeping personal `repeatMs` disabled (`null`) and shared `repeatMs` long
// (10 min) so periodic polling cannot mask event-driven triggers.
const TEST_KEY_ROTATION_TIMING = {
  afterConnectMs: 0,
  maxQuietWaitMs: 500,
  maxRetryMs: 2_000,
  minIntervalMs: 250,
  repeatMs: null,
};
export const TEST_SHARED_KEY_ROTATION_TIMING = {
  ...TEST_KEY_ROTATION_TIMING,
  afterConnectMs: 50,
  repeatMs: 10 * 60_000,
};

function buildOverlayShell(
  shell: Tearleads,
  overrides: Partial<Tearleads>,
): Tearleads {
  return {
    get apiRequests() {
      return shell.apiRequests;
    },
    get apiVersion() {
      return shell.apiVersion;
    },
    blobs: shell.blobs,
    containerContents: overrides.containerContents ?? shell.containerContents,
    database: shell.database,
    deviceFirst: overrides.deviceFirst ?? shell.deviceFirst,
    devices: overrides.devices ?? shell.devices,
    dispose: overrides.dispose ?? (() => shell.dispose()),
    get domainScope() {
      return shell.domainScope;
    },
    documents: overrides.documents ?? shell.documents,
    events: shell.events,
    identity: shell.identity,
    log: (message) => shell.log(message),
    logError: (message, cause) => shell.logError(message, cause),
    network: shell.network,
    openServerEventsSocket: (wsUrl, ticket) =>
      shell.openServerEventsSocket(wsUrl, ticket),
    organizations: overrides.organizations ?? shell.organizations,
    requestWebSocketTicket: () => shell.requestWebSocketTicket(),
    root: shell.root,
    runtime: overrides.runtime ?? shell.runtime,
    securityIncidents: shell.securityIncidents,
    session: overrides.session ?? shell.session,
    subscribeApiNetworkFailures: (listener) =>
      shell.subscribeApiNetworkFailures(listener),
    syncBillingGate: shell.syncBillingGate,
    thumbnails: shell.thumbnails,
    twoFactor: overrides.twoFactor ?? shell.twoFactor,
    userIdentities: overrides.userIdentities ?? shell.userIdentities,
  };
}

/**
 * Assembles a full `Tearleads` facade backed by the Rust WASM `EngineClient`
 * and `@tearleads/client-sdk/engine-workflows`, using `createEngineRuntimeShell`
 * only for reactive host state (`identity`, `session`, `network`, `events`,
 * `blobs`, `apiRequests`, `apiVersion`).
 */
export function assembleEngineSdk(input: {
  readonly engine: EngineClient;
  readonly fastKeyRotation?: boolean | undefined;
  readonly origin: string;
  readonly shell: Tearleads;
  readonly storage: EngineDeviceStorage;
}): { readonly dispose: () => void; readonly sdk: Tearleads } {
  const { engine, fastKeyRotation, origin, shell, storage } = input;
  const runtime = createEngineRuntimeFacade({ engine, origin, shell, storage });
  const workflowShell = buildOverlayShell(shell, { runtime });
  const deps: EngineAuthFacadeDeps = {
    engine,
    origin,
    shell: workflowShell,
    storage,
  };

  let sdkRef!: Tearleads;
  const session = createEngineSessionFacade(deps);
  const devices = createEngineDevicesFacade(deps);
  const twoFactor = createEngineTwoFactorFacade(deps);
  const userIdentities = createEngineUserIdentitiesFacade(deps);
  const organizations = createEngineOrganizationsFacade(deps);
  const data = createEngineDataFacades(deps, () => sdkRef);

  const unsubNetwork = shell.network.subscribe((online) => {
    void setEngineSyncOnline(engine, online && shell.session.syncEnabled);
  });
  let prevEventCount = shell.events.events.length;
  let prevConnected = shell.events.connected;
  const unsubEvents = shell.events.subscribe(() => {
    const nextCount = shell.events.events.length;
    const nextConnected = shell.events.connected;
    const shouldSync =
      nextCount > prevEventCount || (!prevConnected && nextConnected);
    prevEventCount = nextCount;
    prevConnected = nextConnected;
    if (shouldSync) {
      void engine.dispatch({ method: "syncNow" }).catch(() => undefined);
    }
  });

  const unbindRenewal = bindEngineSessionRenewal(engine, shell);
  const unbindRoot = bindEngineSessionRoot(engine, shell, {
    apiBaseUrl: origin,
  });
  const unbindKeyRotation = bindEngineKeyRotation(engine, shell, {
    apiBaseUrl: origin,
    ...(fastKeyRotation
      ? {
          sharedTiming: TEST_SHARED_KEY_ROTATION_TIMING,
          timing: TEST_KEY_ROTATION_TIMING,
        }
      : {}),
  });

  const unsubBilling = engine.onPaymentRequired?.((organizationId) =>
    shell.syncBillingGate.notifyPaymentRequired(organizationId),
  );

  const dispose = () => {
    unsubBilling?.();
    unbindKeyRotation();
    unbindRenewal();
    unbindRoot();
    unsubNetwork();
    unsubEvents();
    data.disposeOpenHandles();
    shell.dispose();
  };

  sdkRef = buildOverlayShell(shell, {
    containerContents: data.containerContents,
    deviceFirst: data.deviceFirst,
    devices,
    dispose,
    documents: data.documents,
    organizations,
    runtime,
    session,
    twoFactor,
    userIdentities,
  });
  return { dispose, sdk: sdkRef };
}

export async function openDeviceRuntime(input: {
  readonly existing?: EngineDeviceStorage | undefined;
  readonly fastKeyRotation?: boolean | undefined;
  readonly fastLaneBackoff?: boolean | undefined;
  readonly keys: Parameters<Tearleads["identity"]["setKeyPairs"]>[0] | null;
  readonly label: string;
  readonly online?: boolean | undefined;
  readonly origin: string;
}): Promise<{
  readonly engine: EngineClient;
  readonly sdk: Tearleads;
  readonly storage: EngineDeviceStorage;
}> {
  const {
    existing,
    fastKeyRotation = false,
    fastLaneBackoff = false,
    keys,
    label,
    online = true,
    origin,
  } = input;
  const storage =
    existing ??
    createDeviceStorage(
      origin,
      label,
      (upstream) => new DeviceTransport(upstream, label),
      undefined,
      fastLaneBackoff,
    );
  let engine!: EngineClient;
  let shell!: Tearleads;
  try {
    engine = await openDeviceEngineClient(storage, origin, online);
    shell = createDeviceRuntimeShell({ engine, online, origin, storage });
    if (keys) await shell.identity.setKeyPairs(keys);
    shellByClient.set(engine, shell);
    const { sdk } = assembleEngineSdk({
      engine,
      fastKeyRotation,
      origin,
      shell,
      storage,
    });
    return { engine, sdk, storage };
  } catch (error) {
    shell?.dispose();
    await engine?.close().catch(() => undefined);
    if (!existing) {
      storage.transport.dispose();
      storage.destroy();
    }
    throw error;
  }
}
