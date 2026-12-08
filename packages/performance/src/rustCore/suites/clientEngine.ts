import {
  BulkCryptoBackend,
  createClientEngineServiceClient,
  createViewModelServiceClient,
  KeyMaterialStorage,
  SliceId,
  StorageBackend,
  TargetPlatform,
} from "@tearleads/core";
import { type BenchmarkSuite, crossCheck, type OperationSpec } from "../suite";

function jsEvaluateWebCapabilities(): boolean {
  const target = "web";
  const storage = "opfs-worker";
  const crypto = "web-crypto";
  const keyMaterial = "non-extractable-crypto-key";
  return (
    target === "web" &&
    storage === "opfs-worker" &&
    crypto === "web-crypto" &&
    keyMaterial === "non-extractable-crypto-key"
  );
}

function createJsSliceCounter() {
  const revisions = new Map<number, number>();
  for (let slice = 1; slice <= 10; slice += 1) {
    revisions.set(slice, 0);
  }
  return (slices: readonly number[]): number => {
    const seen = new Set<number>();
    let last = 0;
    for (const slice of slices) {
      if (seen.has(slice)) continue;
      seen.add(slice);
      last = (revisions.get(slice) ?? 0) + 1;
      revisions.set(slice, last);
    }
    return last;
  };
}

/** Phase 2.0 client-engine and ViewModel boundary benchmark gates. */
export const clientEngineSuite: BenchmarkSuite = {
  id: "client-engine",
  label: "Client engine capabilities and ViewModel slices",
  async prepare({ transport }) {
    const engine = createClientEngineServiceClient(transport);
    const viewmodels = createViewModelServiceClient(transport);

    const capabilityRequest = {
      capabilities: {
        targetPlatform: TargetPlatform.WEB,
        storageBackend: StorageBackend.OPFS_WORKER,
        bulkCryptoBackend: BulkCryptoBackend.WEB_CRYPTO,
        keyMaterialStorage: KeyMaterialStorage.NON_EXTRACTABLE_CRYPTO_KEY,
        fileSaver: true,
      },
    } as const;

    const evaluated = engine.evaluateCapabilities(capabilityRequest);
    crossCheck(
      evaluated.valid === jsEvaluateWebCapabilities(),
      "ClientEngineService.evaluateCapabilities disagrees with JS baseline",
    );

    const session = viewmodels.createViewModelSession({
      scopeKey: "perf-client-engine-baseline",
    });
    const jsTouch = createJsSliceCounter();
    const rustInitial = viewmodels.touchSlices({
      sessionId: session.sessionId,
      slices: [SliceId.EXPLORER, SliceId.SYNC_QUEUES],
    });
    const jsInitial = jsTouch([SliceId.EXPLORER, SliceId.SYNC_QUEUES]);
    crossCheck(
      rustInitial.dirtyRevisions.length === 2 &&
        rustInitial.dirtyRevisions[1]?.revision === BigInt(jsInitial),
      "ViewModelService.touchSlices disagrees with JS slice counter",
    );
    viewmodels.disposeViewModelSession({ sessionId: session.sessionId });

    const ops: OperationSpec[] = [
      {
        id: "client-engine.evaluate-capabilities",
        group: "Client engine",
        label: "Evaluate host capability matrix",
        iterationsPerSample: 50,
        activeBackend: "js",
        runActive: () => {
          if (!jsEvaluateWebCapabilities()) {
            throw new Error("JS capability evaluation failed");
          }
        },
        runRust: () => {
          if (!engine.evaluateCapabilities(capabilityRequest).valid) {
            throw new Error("Rust capability evaluation failed");
          }
        },
      },
      {
        id: "viewmodel.touch-slices",
        group: "ViewModels",
        label: "Create/touch/dispose ViewModel slice session",
        iterationsPerSample: 25,
        activeBackend: "js",
        runActive: () => {
          const touch = createJsSliceCounter();
          if (touch([SliceId.EXPLORER, SliceId.SYNC_QUEUES]) !== 1) {
            throw new Error("JS slice counter failed");
          }
        },
        runRust: () => {
          const created = viewmodels.createViewModelSession({
            scopeKey: "perf-slice-loop",
          });
          const touched = viewmodels.touchSlices({
            sessionId: created.sessionId,
            slices: [SliceId.EXPLORER, SliceId.SYNC_QUEUES],
          });
          viewmodels.disposeViewModelSession({
            sessionId: created.sessionId,
          });
          if (touched.dirtyRevisions.length !== 2) {
            throw new Error("Rust slice touch failed");
          }
        },
      },
    ];
    return ops;
  },
};
