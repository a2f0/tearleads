import {
  BulkCryptoBackend,
  type CoreWasmTransport,
  createCanonicalServiceClient,
  createClientEngineServiceClient,
  createEnvelopeClient,
  createHashServiceClient,
  createPqcClient,
  createViewModelServiceClient,
  KeyMaterialStorage,
  SliceId,
  StorageBackend,
  TargetPlatform,
} from "@tearleads/core";
import { tableRow } from "./reportFormat";
import { measureMedianOpMs } from "./stats";
import { patternBytes } from "./suite";

export type FfiTransportKind = "wasm" | "native";

export interface FfiProfileEntry {
  readonly id: string;
  readonly label: string;
  readonly transport: FfiTransportKind;
  readonly requestBytes: number;
  readonly responseBytes: number;
  readonly hasResponseBytesFields: boolean;
  readonly totalMs: number;
  readonly dispatchMs: number;
  readonly jsWrapperMs: number;
  readonly jsOverheadPct: number;
}

export interface FfiProfileReport {
  readonly transport: FfiTransportKind;
  readonly samples: number;
  readonly entries: readonly FfiProfileEntry[];
}

interface FfiProfileOp {
  readonly id: string;
  readonly label: string;
  readonly iterationsPerSample: number;
  readonly hasResponseBytesFields: boolean;
  readonly bind: (transport: CoreWasmTransport) => () => void;
}

/** Runs `call` on a client that `create` makes once for the transport. */
function onClient<Client>(
  create: (transport: CoreWasmTransport) => Client,
  call: (client: Client) => void,
): FfiProfileOp["bind"] {
  return (transport) => {
    const client = create(transport);
    return () => call(client);
  };
}

const CANONICAL_SAMPLE_JSON = JSON.stringify({
  version: 1,
  containerId: "container-ffi-profile",
  organizationId: "organization-ffi-profile",
  epoch: 7,
  previousManifestHash: "a".repeat(64),
  eventHash: "b".repeat(64),
  directGrants: Array.from({ length: 8 }, (_, index) => ({
    subjectType: index % 2 === 0 ? "group" : "user",
    subjectId: `subject-${index}`,
    accessLevel: index % 2 === 0 ? "write" : "read",
  })),
});

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function buildCoreProfileOps(
  transport: CoreWasmTransport,
): readonly FfiProfileOp[] {
  const smallBytes = patternBytes(32);
  const key = patternBytes(32, 17, 5);
  const iv = patternBytes(12, 5, 1);
  const plain4k = patternBytes(4 * 1024);
  const pqcSeed = patternBytes(32, 11, 3);
  const pqcMessage = patternBytes(1024, 31, 0);

  const pqcSetup = createPqcClient(transport);
  const dsaPair = pqcSetup.mlDsa87Keygen({ seed: pqcSeed });
  const { signature } = pqcSetup.mlDsa87Sign({
    message: pqcMessage,
    secretKey: dsaPair.secretKey,
    deterministic: true,
  });

  return [
    {
      id: "hash.sha256-32b",
      label: "SHA-256 (32 B)",
      iterationsPerSample: 2000,
      hasResponseBytesFields: true,
      bind: onClient(createHashServiceClient, (hash) => {
        hash.sha256({ data: smallBytes });
      }),
    },
    {
      id: "canonical.serialize",
      label: "Canonical JSON (~700 B)",
      iterationsPerSample: 1000,
      hasResponseBytesFields: false,
      bind: onClient(createCanonicalServiceClient, (canonical) => {
        canonical.canonicalizeJson({ json: CANONICAL_SAMPLE_JSON });
      }),
    },
    {
      id: "envelope.aes-gcm-seal-4kb",
      label: "AES-256-GCM seal (4 KB)",
      iterationsPerSample: 400,
      hasResponseBytesFields: true,
      bind: onClient(createEnvelopeClient, (envelope) => {
        envelope.aesGcmSeal({ key, iv, plaintext: plain4k });
      }),
    },
    {
      id: "pqc.ml-dsa-87.verify",
      label: "ML-DSA-87 verify (1 KB)",
      iterationsPerSample: 15,
      hasResponseBytesFields: false,
      bind: onClient(createPqcClient, (pqc) => {
        pqc.mlDsa87Verify({
          signature,
          message: pqcMessage,
          publicKey: dsaPair.publicKey,
        });
      }),
    },
    {
      id: "pqc.ml-dsa-87.sign",
      label: "ML-DSA-87 sign (1 KB)",
      iterationsPerSample: 10,
      hasResponseBytesFields: true,
      bind: onClient(createPqcClient, (pqc) => {
        pqc.mlDsa87Sign({
          message: pqcMessage,
          secretKey: dsaPair.secretKey,
          deterministic: true,
        });
      }),
    },
  ];
}

function buildEngineProfileOps(
  transport: CoreWasmTransport,
): readonly FfiProfileOp[] {
  const vmSetup = createViewModelServiceClient(transport);
  const scopeKey = `ffi-profile-vm-${Date.now()}`;
  vmSetup.disposeScopeSessions({ scopeKey });
  const { sessionId } = vmSetup.createViewModelSession({ scopeKey });

  const capInput = {
    capabilities: {
      targetPlatform: TargetPlatform.NATIVE,
      storageBackend: StorageBackend.NATIVE_SQLITE,
      bulkCryptoBackend: BulkCryptoBackend.NATIVE_RUST,
      keyMaterialStorage: KeyMaterialStorage.NATIVE_KEYCHAIN,
    },
  };
  const touchInput = {
    sessionId,
    scopeKey,
    slices: [SliceId.SYNC_QUEUES, SliceId.EXPLORER, SliceId.SYNC_QUEUES],
  };

  return [
    {
      id: "client-engine.evaluate-capabilities",
      label: "Evaluate capabilities",
      iterationsPerSample: 2000,
      hasResponseBytesFields: false,
      bind: onClient(createClientEngineServiceClient, (engine) => {
        engine.evaluateCapabilities(capInput);
      }),
    },
    {
      id: "viewmodel.touch-slices",
      label: "ViewModel touchSlices",
      iterationsPerSample: 2000,
      hasResponseBytesFields: false,
      bind: onClient(createViewModelServiceClient, (viewmodels) => {
        viewmodels.touchSlices(touchInput);
      }),
    },
  ];
}

function captureWireExchange(
  op: FfiProfileOp,
  transport: CoreWasmTransport,
): { readonly request: Uint8Array; readonly response: Uint8Array } {
  let request: Uint8Array | undefined;
  let response: Uint8Array | undefined;
  const spy: CoreWasmTransport = {
    coreVersion: () => transport.coreVersion(),
    dispatch(requestBytes) {
      request = requestBytes.slice();
      const responseBytes = transport.dispatch(requestBytes);
      response = responseBytes.slice();
      return responseBytes;
    },
  };
  op.bind(spy)();
  if (!request || !response) {
    throw new Error(
      `FFI profile failed to capture wire buffers for '${op.id}'`,
    );
  }
  return { request, response };
}

async function profileOperation(
  op: FfiProfileOp,
  transport: CoreWasmTransport,
  transportKind: FfiTransportKind,
  samples: number,
  iterationsOverride?: number,
): Promise<FfiProfileEntry> {
  const iters = iterationsOverride ?? op.iterationsPerSample;
  const { request, response } = captureWireExchange(op, transport);
  const invokeReal = op.bind(transport);

  const totalMs = await measureMedianOpMs(invokeReal, iters, samples);
  const dispatchMs = await measureMedianOpMs(
    () => {
      transport.dispatch(request);
    },
    iters,
    samples,
  );

  const loopbackTransport: CoreWasmTransport = {
    coreVersion: () => transport.coreVersion(),
    dispatch: () => response.slice(),
  };
  const invokeLoopback = op.bind(loopbackTransport);
  const loopbackRawMs = await measureMedianOpMs(invokeLoopback, iters, samples);
  const copyBaselineMs = await measureMedianOpMs(
    () => {
      response.slice();
    },
    iters,
    samples,
  );
  const jsWrapperMs = Math.max(0, round6(loopbackRawMs - copyBaselineMs));
  const jsOverheadPct =
    totalMs > 0
      ? Math.min(100, Math.round((jsWrapperMs / totalMs) * 1000) / 10)
      : 0;

  return {
    id: op.id,
    label: op.label,
    transport: transportKind,
    requestBytes: request.byteLength,
    responseBytes: response.byteLength,
    hasResponseBytesFields: op.hasResponseBytesFields,
    totalMs,
    dispatchMs,
    jsWrapperMs,
    jsOverheadPct,
  };
}

/**
 * Decomposes end-to-end `callCoreRpc` cost into raw transport dispatch + Rust
 * execution versus JS Protobuf encode/decode, `detachBytesFields`, and zeroize.
 */
export async function runFfiProfile(options: {
  readonly transport: CoreWasmTransport;
  readonly transportKind: FfiTransportKind;
  readonly samples: number;
  readonly iterationsOverride?: number;
}): Promise<FfiProfileReport> {
  const ops = [
    ...buildCoreProfileOps(options.transport),
    ...buildEngineProfileOps(options.transport),
  ];
  const entries: FfiProfileEntry[] = [];
  for (const op of ops) {
    entries.push(
      await profileOperation(
        op,
        options.transport,
        options.transportKind,
        options.samples,
        options.iterationsOverride,
      ),
    );
  }
  return {
    transport: options.transportKind,
    samples: options.samples,
    entries,
  };
}

function formatUs(ms: number): string {
  return (ms * 1000).toFixed(2);
}

export function formatFfiProfileReport(report: FfiProfileReport): string {
  const lines = [
    `FFI Overhead Decomposition (${report.transport}, samples=${report.samples})`,
    "| Operation | Req B | Resp B | Bytes out | Total (us) | Dispatch+Rust (us) | JS Wrapper (us) | JS % |",
    "| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: |",
    ...report.entries.map((entry) =>
      tableRow(
        entry.label,
        entry.requestBytes,
        entry.responseBytes,
        entry.hasResponseBytesFields ? "yes" : "no",
        formatUs(entry.totalMs),
        formatUs(entry.dispatchMs),
        formatUs(entry.jsWrapperMs),
        `${entry.jsOverheadPct.toFixed(1)}%`,
      ),
    ),
  ];
  return lines.join("\n");
}
