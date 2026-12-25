import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { defaultCoreTransport as pageCoreTransport } from "@tearleads/core/page-wasm";
import {
  AppRuntimeEventKind,
  CoreAppRuntimeStatus,
  CoreDatabaseFailureKind,
  createCanonicalServiceClient,
  createClientBackupServiceClient,
  createClientEngineServiceClient,
  createClientPersistenceServiceClient,
  createClientSyncServiceClient,
  createContainerKeyingServiceClient,
  createCoreServiceClient,
  createDocumentProjectorServiceClient,
  createEnvelopeClient,
  createHashServiceClient,
  createIdentityClient,
  createPqcClient,
  createRuntimeViewModelServiceClient,
  createSliceViewModelServiceClient,
  createUserDeviceStateServiceClient,
  createViewModelServiceClient,
  ErrorCode,
  QueueReadEventKind,
  QueueReadStatus,
  SeedPhraseStatus,
  TearleadsCoreError,
} from "./index";

describe("slim page-helpers WASM (@tearleads/core/page-wasm)", () => {
  test("compiled module has zero host imports and is less than half the full core WASM", async () => {
    const pkgDir = resolve(import.meta.dir, "../pkg");
    const [fullWasm, pageWasm] = await Promise.all([
      readFile(resolve(pkgDir, "tearleads_wasm_bg.wasm")),
      readFile(resolve(pkgDir, "page/tearleads_page_wasm_bg.wasm")),
    ]);
    const pageModule = new WebAssembly.Module(pageWasm);
    expect(WebAssembly.Module.imports(pageModule)).toEqual([]);
    expect(pageWasm.byteLength).toBeGreaterThan(0);
    expect(pageWasm.byteLength).toBeLessThan(fullWasm.byteLength * 0.5);
  });

  test("answers every browser/renderer page-helper RPC family", async () => {
    const core = createCoreServiceClient(pageCoreTransport);
    expect(core.ping({ message: "page" }).message).toBe("page");

    const hash = createHashServiceClient(pageCoreTransport);
    expect(
      hash.sha256({ data: new TextEncoder().encode("abc") }).digest,
    ).toHaveLength(32);
    // Inputs over 256 KiB cross the RPC boundary through streaming SHA-256
    // (packages/crypto/src/primitives/hashClient.ts).
    const largeChunk = new Uint8Array(256 * 1024).fill(0x61);
    const tailChunk = new Uint8Array(64).fill(0x62);
    const streamState = hash.sha256StreamUpdate({
      data: largeChunk,
      state: new Uint8Array(0),
    }).state;
    const streamedDigest = hash.sha256StreamFinalize({
      data: tailChunk,
      state: streamState,
    }).digest;
    const expectedLarge = new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new Uint8Array([...largeChunk, ...tailChunk]),
      ),
    );
    expect(streamedDigest).toEqual(expectedLarge);
    expect(
      hash.hmacSha256({
        data: new TextEncoder().encode("msg"),
        key: new TextEncoder().encode("key"),
      }).tag,
    ).toHaveLength(32);

    const canonical = createCanonicalServiceClient(pageCoreTransport);
    expect(
      canonical.canonicalizeJson({ json: '{"b":1,"a":2}' }).outcome,
    ).toEqual({
      case: "canonicalJson",
      value: '{"a":2,"b":1}',
    });
    expect(
      canonical.parseArtifactSigner({ deviceName: "root" }).device,
    ).toBeUndefined();

    const identity = createIdentityClient(pageCoreTransport);
    expect(
      identity.normalizeSeedPhrase({ seedPhrase: "  Abandon   ART  " })
        .seedPhrase,
    ).toBe("abandon art");
    expect(
      identity.validateSeedPhrase({ seedPhrase: "not valid" }).status,
    ).toBe(SeedPhraseStatus.WRONG_WORD_COUNT);

    const deviceState = createUserDeviceStateServiceClient(pageCoreTransport);
    expect(
      deviceState.parseDevicePairingToken({ raw: "invalid" }).token,
    ).toBeUndefined();

    const persistence = createClientPersistenceServiceClient(pageCoreTransport);
    expect(
      persistence.classifyDatabaseErrorChain({
        busyMessage: "database is locked",
        hasUnavailableErrorInstance: false,
        messages: ["database is locked"],
      }).kind,
    ).toBe(CoreDatabaseFailureKind.BUSY);

    const backup = createClientBackupServiceClient(pageCoreTransport);
    expect(() =>
      backup.parseBackupFileHeader({ bytes: new Uint8Array([0, 1, 2]) }),
    ).toThrow(TearleadsCoreError);

    const sync = createClientSyncServiceClient(pageCoreTransport);
    expect(
      sync.classifySyncRefusal({ refusalCode: "remotely_purged" }).valid,
    ).toBe(true);

    const projector = createDocumentProjectorServiceClient(pageCoreTransport);
    expect(
      projector.inferFileMimeType({ fileName: "notes.pdf" }).inferredMimeType,
    ).toBe("application/pdf");

    const runtime = createRuntimeViewModelServiceClient(pageCoreTransport);
    expect(runtime.resolveAppHostProfile({ variant: "app" }).variantId).toBe(
      "app",
    );
    expect(
      runtime.transitionAppRuntime({
        eventGeneration: 0,
        eventKind: AppRuntimeEventKind.IDENTITY_SELECTED,
        generation: 0,
        hasIdentity: true,
        status: CoreAppRuntimeStatus.KEYLESS,
      }).status,
    ).toBe(CoreAppRuntimeStatus.OPENING_ENGINE);

    const slices = createSliceViewModelServiceClient(pageCoreTransport);
    expect(
      slices.transitionQueueRead({
        currentRead: 1,
        eventKind: QueueReadEventKind.READ_FINISHED,
        eventRead: 1,
        status: QueueReadStatus.LOADING,
      }).changed,
    ).toBe(true);
  });

  test("rejects heavyweight and server-only RPCs with UNIMPLEMENTED", () => {
    const expectUnimplemented = (call: () => unknown) => {
      try {
        call();
        throw new Error("Expected TearleadsCoreError(UNIMPLEMENTED)");
      } catch (error) {
        expect(error).toBeInstanceOf(TearleadsCoreError);
        expect((error as TearleadsCoreError).code).toBe(
          ErrorCode.UNIMPLEMENTED,
        );
      }
    };

    expectUnimplemented(() =>
      createPqcClient(pageCoreTransport).mlDsa87Keygen({
        seed: new Uint8Array(32),
      }),
    );
    expectUnimplemented(() =>
      createEnvelopeClient(pageCoreTransport).wrapDek({
        dek: new Uint8Array(32),
        recipients: [],
      }),
    );
    expectUnimplemented(() =>
      createIdentityClient(pageCoreTransport).deriveIdentityKeyPairs({
        seedPhrase: "abandon",
      }),
    );
    expectUnimplemented(() =>
      createContainerKeyingServiceClient(
        pageCoreTransport,
      ).verifyAccessManifest({}),
    );
    expectUnimplemented(() =>
      createClientEngineServiceClient(pageCoreTransport).getEngineInfo({}),
    );
    expectUnimplemented(() =>
      createViewModelServiceClient(pageCoreTransport).createViewModelSession({
        scopeKey: "test",
      }),
    );
  });
});
