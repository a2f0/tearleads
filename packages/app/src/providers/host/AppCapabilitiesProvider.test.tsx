import { afterEach, expect, test } from "bun:test";
import {
  createUnavailableDirectCheckout,
  type DirectCheckoutCapability,
  type FileSaver,
  type PurchasesCapability,
} from "@tearleads/client-sdk";
import { act, cleanup, render } from "@testing-library/react";
import { memo } from "react";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import type { FileViewer } from "../../host/FileViewer";
import { AppRuntimeProvider } from "../AppRuntimeProvider";
import { useDirectCheckout } from "../direct-checkout/DirectCheckoutProvider";
import { useFileSaver } from "../file-saver/FileSaverProvider";
import { useFileViewer } from "../file-viewer/FileViewerProvider";
import {
  type IdentityLinkResolver,
  useIdentityLinkResolver,
} from "../identity-links/IdentityLinkResolverProvider";
import {
  useOptionalPurchases,
  usePurchases,
} from "../purchases/PurchasesProvider";
import { useSyncMode } from "../sync-mode/SyncModeProvider";

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

test("AppRuntimeProvider collapses all 6 capability hooks into AppCapabilitiesProvider once per mount", () => {
  const counts = {
    directCheckout: 0,
    fileSaver: 0,
    fileViewer: 0,
    purchases: 0,
  };
  const customFileSaver: FileSaver = {
    saveFile: async () => undefined,
  };
  const customFileViewer: FileViewer = {
    viewFile: async () => undefined,
  };
  const customPurchases: PurchasesCapability = {
    bindOrganization: async () => undefined,
    hasActiveSyncEntitlement: async () => false,
    identify: async () => undefined,
    isAvailable: true,
    listSyncOptions: async () => [],
    moveNativeSubscription: async () => ({ organizationId: "org-1" }),
    nativeStore: "test_store",
    purchaseSync: async () => ({ syncEntitlementActive: false }),
    reset: async () => undefined,
  };
  const customDirectCheckout: DirectCheckoutCapability = {
    ...createUnavailableDirectCheckout(),
    isAvailable: true,
  };

  const captured: {
    directCheckout: DirectCheckoutCapability | null;
    fileSaver: FileSaver | null;
    fileViewer: FileViewer | null;
    optionalPurchases: PurchasesCapability | null;
    purchases: PurchasesCapability | null;
    resolver: IdentityLinkResolver | null;
    syncMode: ReturnType<typeof useSyncMode> | null;
  } = {
    directCheckout: null,
    fileSaver: null,
    fileViewer: null,
    optionalPurchases: null,
    purchases: null,
    resolver: null,
    syncMode: null,
  };

  function Probe({ tick }: { readonly tick: number }) {
    void tick;
    captured.fileSaver = useFileSaver();
    captured.fileViewer = useFileViewer();
    captured.purchases = usePurchases();
    captured.optionalPurchases = useOptionalPurchases();
    captured.directCheckout = useDirectCheckout();
    captured.syncMode = useSyncMode();
    captured.resolver = useIdentityLinkResolver();
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    createDirectCheckout: () => {
      counts.directCheckout += 1;
      return customDirectCheckout;
    },
    createFileSaver: () => {
      counts.fileSaver += 1;
      return customFileSaver;
    },
    createFileViewer: () => {
      counts.fileViewer += 1;
      return customFileViewer;
    },
    createPurchases: () => {
      counts.purchases += 1;
      return customPurchases;
    },
    wsUrl: "ws://localhost:3001/events",
  });

  const view = render(
    <AppRuntimeProvider autoProvisionEnabled={false} hostConfig={hostConfig}>
      <Probe tick={0} />
    </AppRuntimeProvider>,
  );

  expect(captured.fileSaver).toBe(customFileSaver);
  expect(captured.fileViewer).toBe(customFileViewer);
  expect(captured.purchases).toBe(customPurchases);
  expect(captured.optionalPurchases).toBe(customPurchases);
  expect(captured.directCheckout).toBe(customDirectCheckout);
  expect(captured.syncMode?.mode).toBe("sync");
  expect(captured.syncMode?.syncEnabled).toBe(true);
  expect(captured.resolver?.isCurrent()).toBe(true);

  const initialResolver = captured.resolver;

  // Toggling sync mode updates syncMode without rebuilding static host
  // capabilities or invalidating the identity link resolver.
  act(() => {
    captured.syncMode?.setMode("local-only");
  });
  expect(captured.syncMode?.mode).toBe("local-only");
  expect(captured.syncMode?.syncEnabled).toBe(false);
  expect(captured.resolver).toBe(initialResolver);

  view.rerender(
    <AppRuntimeProvider autoProvisionEnabled={false} hostConfig={hostConfig}>
      <Probe tick={1} />
    </AppRuntimeProvider>,
  );
  expect(counts).toEqual({
    directCheckout: 1,
    fileSaver: 1,
    fileViewer: 1,
    purchases: 1,
  });

  view.unmount();
});

test("toggling syncMode does not re-render static host capability consumers", () => {
  const renders = {
    directCheckout: 0,
    fileSaver: 0,
    fileViewer: 0,
    purchases: 0,
    syncMode: 0,
  };
  let setMode: ((mode: "local-only" | "sync") => void) | null = null;

  const FileSaverConsumer = memo(function FileSaverConsumer() {
    useFileSaver();
    renders.fileSaver += 1;
    return null;
  });
  const FileViewerConsumer = memo(function FileViewerConsumer() {
    useFileViewer();
    renders.fileViewer += 1;
    return null;
  });
  const PurchasesConsumer = memo(function PurchasesConsumer() {
    usePurchases();
    renders.purchases += 1;
    return null;
  });
  const DirectCheckoutConsumer = memo(function DirectCheckoutConsumer() {
    useDirectCheckout();
    renders.directCheckout += 1;
    return null;
  });
  const SyncModeConsumer = memo(function SyncModeConsumer() {
    const syncMode = useSyncMode();
    setMode = syncMode.setMode;
    renders.syncMode += 1;
    return null;
  });

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    wsUrl: "ws://localhost:3001/events",
  });

  const view = render(
    <AppRuntimeProvider autoProvisionEnabled={false} hostConfig={hostConfig}>
      <FileSaverConsumer />
      <FileViewerConsumer />
      <PurchasesConsumer />
      <DirectCheckoutConsumer />
      <SyncModeConsumer />
    </AppRuntimeProvider>,
  );

  expect(renders).toEqual({
    directCheckout: 1,
    fileSaver: 1,
    fileViewer: 1,
    purchases: 1,
    syncMode: 1,
  });

  act(() => {
    setMode?.("local-only");
  });

  expect(renders).toEqual({
    directCheckout: 1,
    fileSaver: 1,
    fileViewer: 1,
    purchases: 1,
    syncMode: 2,
  });

  view.unmount();
});
