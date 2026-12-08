import {
  BulkCryptoBackend,
  type ClientEngineServiceClient,
  createClientEngineServiceClient,
  createViewModelServiceClient,
  KeyMaterialStorage,
  SliceId,
  StorageBackend,
  TargetPlatform,
  type ViewModelServiceClient,
} from "@tearleads/core";
import { type BenchmarkSuite, crossCheck, type OperationSpec } from "../suite";

interface JsCapabilityMatrix {
  readonly targetPlatform: TargetPlatform;
  readonly storageBackend?: StorageBackend;
  readonly bulkCryptoBackend?: BulkCryptoBackend;
  readonly keyMaterialStorage?: KeyMaterialStorage;
  readonly reuseDatabaseWorker?: boolean;
}

interface JsCapabilityEvaluation {
  readonly valid: boolean;
  readonly resolvedStorageBackend: StorageBackend;
  readonly resolvedBulkCryptoBackend: BulkCryptoBackend;
  readonly requiresWebCryptoBulkAead: boolean;
  readonly supportsNativeDirectIo: boolean;
  readonly warnings: string[];
}

const CAPABILITY_INPUTS: readonly JsCapabilityMatrix[] = [
  {
    targetPlatform: TargetPlatform.WEB,
    storageBackend: StorageBackend.OPFS_WORKER,
    bulkCryptoBackend: BulkCryptoBackend.WEB_CRYPTO,
    keyMaterialStorage: KeyMaterialStorage.NON_EXTRACTABLE_CRYPTO_KEY,
  },
  {
    targetPlatform: TargetPlatform.CAPACITOR,
    keyMaterialStorage: KeyMaterialStorage.NON_EXTRACTABLE_CRYPTO_KEY,
    reuseDatabaseWorker: false,
  },
  {
    targetPlatform: TargetPlatform.NATIVE,
    storageBackend: StorageBackend.NATIVE_SQLITE,
    bulkCryptoBackend: BulkCryptoBackend.NATIVE_RUST,
    keyMaterialStorage: KeyMaterialStorage.NATIVE_KEYCHAIN,
  },
];

const TOUCH_SLICES_INPUT: readonly SliceId[] = [
  SliceId.SYNC_QUEUES,
  SliceId.EXPLORER,
  SliceId.SYNC_QUEUES,
];

function isWebViewPlatform(platform: TargetPlatform): boolean {
  return (
    platform === TargetPlatform.CAPACITOR ||
    platform === TargetPlatform.ELECTROBUN
  );
}

function defaultKeyMaterial(platform: TargetPlatform): KeyMaterialStorage {
  if (platform === TargetPlatform.WEB) {
    return KeyMaterialStorage.NON_EXTRACTABLE_CRYPTO_KEY;
  }
  return isWebViewPlatform(platform)
    ? KeyMaterialStorage.RAW_BYTES
    : KeyMaterialStorage.NATIVE_KEYCHAIN;
}

function collectWebCapabilityIssues(
  storage: StorageBackend,
  keyMaterial: KeyMaterialStorage,
  warnings: string[],
): boolean {
  let valid = true;
  if (storage === StorageBackend.NATIVE_SQLITE) {
    valid = false;
    warnings.push("web cannot use native sqlite");
  }
  if (keyMaterial === KeyMaterialStorage.NATIVE_KEYCHAIN) {
    valid = false;
    warnings.push("web cannot use native keychain");
  }
  return valid;
}

function collectWebViewWarnings(
  storage: StorageBackend,
  keyMaterial: KeyMaterialStorage,
  reuseDatabaseWorker: boolean,
  warnings: string[],
): void {
  if (keyMaterial === KeyMaterialStorage.NON_EXTRACTABLE_CRYPTO_KEY) {
    warnings.push("webview needs raw bytes");
  }
  if (!reuseDatabaseWorker && storage === StorageBackend.OPFS_WORKER) {
    warnings.push("webview should reuse database worker");
  }
}

function jsEvaluateCapabilities(
  matrix: JsCapabilityMatrix,
): JsCapabilityEvaluation {
  const isBrowserOrWebView =
    matrix.targetPlatform === TargetPlatform.WEB ||
    isWebViewPlatform(matrix.targetPlatform);
  const resolvedStorageBackend =
    matrix.storageBackend ??
    (isBrowserOrWebView
      ? StorageBackend.OPFS_WORKER
      : StorageBackend.NATIVE_SQLITE);
  const requestedCrypto =
    matrix.bulkCryptoBackend ??
    (isBrowserOrWebView
      ? BulkCryptoBackend.WEB_CRYPTO
      : BulkCryptoBackend.NATIVE_RUST);
  const resolvedKeyMaterial =
    matrix.keyMaterialStorage ?? defaultKeyMaterial(matrix.targetPlatform);

  const warnings: string[] = [];
  let resolvedBulkCryptoBackend = requestedCrypto;
  if (isBrowserOrWebView && requestedCrypto === BulkCryptoBackend.NATIVE_RUST) {
    warnings.push("override webview crypto to webcrypto");
    resolvedBulkCryptoBackend = BulkCryptoBackend.WEB_CRYPTO;
  }

  const valid =
    matrix.targetPlatform === TargetPlatform.WEB
      ? collectWebCapabilityIssues(
          resolvedStorageBackend,
          resolvedKeyMaterial,
          warnings,
        )
      : true;
  if (isWebViewPlatform(matrix.targetPlatform)) {
    collectWebViewWarnings(
      resolvedStorageBackend,
      resolvedKeyMaterial,
      matrix.reuseDatabaseWorker ?? false,
      warnings,
    );
  }

  return {
    valid,
    resolvedStorageBackend,
    resolvedBulkCryptoBackend,
    requiresWebCryptoBulkAead:
      resolvedBulkCryptoBackend === BulkCryptoBackend.WEB_CRYPTO,
    supportsNativeDirectIo:
      !isBrowserOrWebView &&
      resolvedStorageBackend === StorageBackend.NATIVE_SQLITE,
    warnings,
  };
}

function createJsSliceSession(scopeKey: string) {
  const revisions = new Map<SliceId, bigint>([
    [SliceId.RUNTIME, 0n],
    [SliceId.EXPLORER, 0n],
    [SliceId.DOCUMENT_SESSION, 0n],
    [SliceId.DOCUMENT_HISTORY, 0n],
    [SliceId.CALENDAR, 0n],
    [SliceId.SYNC_QUEUES, 0n],
    [SliceId.ORG_MANAGER, 0n],
    [SliceId.FAVORITES, 0n],
    [SliceId.CONTACTS, 0n],
    [SliceId.SYSTEM_MONITOR, 0n],
  ]);
  return (callerScope: string, slices: readonly SliceId[]) => {
    if (callerScope !== scopeKey) {
      throw new Error("session not found");
    }
    const dirty = new Set<SliceId>(slices);
    const updated: Array<{ slice: SliceId; revision: bigint }> = [];
    for (const slice of revisions.keys()) {
      if (!dirty.has(slice)) continue;
      const next = (revisions.get(slice) ?? 0n) + 1n;
      revisions.set(slice, next);
      updated.push({ slice, revision: next });
    }
    return updated;
  };
}

function crossCheckCapabilities(engine: ClientEngineServiceClient): void {
  for (const input of CAPABILITY_INPUTS) {
    const jsEval = jsEvaluateCapabilities(input);
    const rustEval = engine.evaluateCapabilities({ capabilities: input });
    crossCheck(
      rustEval.valid === jsEval.valid &&
        rustEval.resolvedStorageBackend === jsEval.resolvedStorageBackend &&
        rustEval.resolvedBulkCryptoBackend ===
          jsEval.resolvedBulkCryptoBackend &&
        rustEval.requiresWebCryptoBulkAead ===
          jsEval.requiresWebCryptoBulkAead &&
        rustEval.supportsNativeDirectIo === jsEval.supportsNativeDirectIo &&
        rustEval.warnings.length === jsEval.warnings.length,
      "ClientEngineService.evaluateCapabilities disagrees with JS baseline",
    );
  }
}

function prepareSliceSession(
  viewmodels: ViewModelServiceClient,
  scopeKey: string,
) {
  viewmodels.disposeScopeSessions({ scopeKey });
  const rustSession = viewmodels.createViewModelSession({ scopeKey });
  const jsTouch = createJsSliceSession(scopeKey);
  const rustInitial = viewmodels.touchSlices({
    sessionId: rustSession.sessionId,
    scopeKey,
    slices: [...TOUCH_SLICES_INPUT],
  });
  const jsInitial = jsTouch(scopeKey, TOUCH_SLICES_INPUT);
  crossCheck(
    rustInitial.dirtyRevisions.length === jsInitial.length &&
      rustInitial.dirtyRevisions.every(
        (entry, index) =>
          entry.slice === jsInitial[index]?.slice &&
          entry.revision === jsInitial[index]?.revision,
      ),
    "ViewModelService.touchSlices disagrees with JS slice session",
  );
  return { jsTouch, rustSessionId: rustSession.sessionId };
}

/** Phase 2.0 client-engine and ViewModel boundary benchmark gates. */
export const clientEngineSuite: BenchmarkSuite = {
  id: "client-engine",
  label: "Client engine capabilities and ViewModel slices",
  async prepare({ transport }) {
    const engine = createClientEngineServiceClient(transport);
    const viewmodels = createViewModelServiceClient(transport);
    const scopeKey = "perf-client-engine-baseline";

    crossCheckCapabilities(engine);
    const { jsTouch, rustSessionId } = prepareSliceSession(
      viewmodels,
      scopeKey,
    );

    const ops: OperationSpec[] = [
      {
        id: "client-engine.evaluate-capabilities",
        group: "Client engine",
        label: "Evaluate host capability matrix (3 targets)",
        iterationsPerSample: 50,
        activeBackend: "js",
        runActive: () => {
          for (const input of CAPABILITY_INPUTS) {
            if (!jsEvaluateCapabilities(input).valid) {
              throw new Error("JS capability evaluation failed");
            }
          }
        },
        runRust: () => {
          for (const input of CAPABILITY_INPUTS) {
            if (!engine.evaluateCapabilities({ capabilities: input }).valid) {
              throw new Error("Rust capability evaluation failed");
            }
          }
        },
      },
      {
        id: "viewmodel.touch-slices",
        group: "ViewModels",
        label: "Touch and deduplicate ViewModel slice revisions",
        iterationsPerSample: 50,
        activeBackend: "js",
        runActive: () => {
          if (jsTouch(scopeKey, TOUCH_SLICES_INPUT).length !== 2) {
            throw new Error("JS slice touch failed");
          }
        },
        runRust: () => {
          if (
            viewmodels.touchSlices({
              sessionId: rustSessionId,
              scopeKey,
              slices: [...TOUCH_SLICES_INPUT],
            }).dirtyRevisions.length !== 2
          ) {
            throw new Error("Rust slice touch failed");
          }
        },
      },
    ];
    return ops;
  },
};
