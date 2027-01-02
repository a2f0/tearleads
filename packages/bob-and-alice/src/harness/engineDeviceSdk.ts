import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import {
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
import { TEST_SHARED_KEY_ROTATION_TIMING } from "./engineDeviceNativeStorage";
import { createEngineOrganizationsFacade } from "./engineDeviceOrgFacade";
import { setEngineSyncOnline } from "./engineDeviceSyncControl";
import type {
  EngineAuthFacadeDeps,
  EngineDeviceStorage,
} from "./engineDeviceTypes";
import { DeviceTransport } from "./transport";

export { TEST_SHARED_KEY_ROTATION_TIMING };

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
    userIdentities: overrides.userIdentities ?? shell.userIdentities,
  };
}

/** A device's SDK, and what its host does with the engine for the user. */
export interface DeviceSdk extends Tearleads {
  readonly devices: ReturnType<typeof createEngineDevicesFacade>;
  readonly twoFactor: ReturnType<typeof createEngineTwoFactorFacade>;
}

/**
 * Assembles a full `Tearleads` facade backed by the Rust WASM `EngineClient`
 * and `@tearleads/client-sdk/engine-workflows`, using `createEngineRuntimeShell`
 * only for reactive host state (`identity`, `session`, `network`, `events`,
 * `blobs`, `apiRequests`, `apiVersion`).
 */
export function assembleEngineSdk(input: {
  readonly engine: EngineClient;
  readonly origin: string;
  readonly shell: Tearleads;
  readonly storage: EngineDeviceStorage;
}): { readonly dispose: () => void; readonly sdk: DeviceSdk } {
  const { engine, origin, shell, storage } = input;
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

  const unsubBilling = engine.onPaymentRequired?.((organizationId) =>
    shell.syncBillingGate.notifyPaymentRequired(organizationId),
  );

  const dispose = () => {
    unsubBilling?.();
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
    dispose,
    documents: data.documents,
    organizations,
    runtime,
    session,
    userIdentities,
  });
  const sdk = Object.assign(sdkRef, {
    devices: createEngineDevicesFacade(deps),
    twoFactor: createEngineTwoFactorFacade(deps),
  });
  return { dispose, sdk };
}

export async function openDeviceRuntime(input: {
  readonly existing?: EngineDeviceStorage | undefined;
  readonly fastKeyRotation?: boolean | undefined;
  readonly fastLaneBackoff?: boolean | undefined;
  readonly keys: Parameters<Tearleads["identity"]["setKeyPairs"]>[0] | null;
  readonly label: string;
  readonly online?: boolean | undefined;
  readonly origin: string;
  readonly persistent?: boolean | undefined;
}): Promise<{
  readonly engine: EngineClient;
  readonly sdk: DeviceSdk;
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
    persistent = false,
  } = input;
  const storage =
    existing ??
    createDeviceStorage(
      origin,
      label,
      (upstream) => new DeviceTransport(upstream, label),
      undefined,
      fastLaneBackoff,
      persistent,
      fastKeyRotation,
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
