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
  DocumentProjectionMode,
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
    let backupError: unknown;
    try {
      backup.parseBackupFileHeader({ bytes: new Uint8Array([0, 1, 2]) });
    } catch (error) {
      backupError = error;
    }
    expect(backupError).toBeInstanceOf(TearleadsCoreError);
    expect((backupError as TearleadsCoreError).code).not.toBe(
      ErrorCode.UNIMPLEMENTED,
    );

    const projector = createDocumentProjectorServiceClient(pageCoreTransport);
    expect(
      projector.inferFileMimeType({ fileName: "notes.pdf" }).inferredMimeType,
    ).toBe("application/pdf");
    expect(
      projector.projectDocument({
        documentKind: "note",
        mode: DocumentProjectionMode.STATE,
        text: "hello",
      }).title,
    ).toBe("hello");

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

  test("routes every hand-typed allowlist method without UNIMPLEMENTED", () => {
    const core = createCoreServiceClient(pageCoreTransport);
    const hash = createHashServiceClient(pageCoreTransport);
    const identity = createIdentityClient(pageCoreTransport);
    const deviceState = createUserDeviceStateServiceClient(pageCoreTransport);
    const persistence = createClientPersistenceServiceClient(pageCoreTransport);
    const backup = createClientBackupServiceClient(pageCoreTransport);
    const runtime = createRuntimeViewModelServiceClient(pageCoreTransport);

    const allowlistedCalls: ReadonlyArray<readonly [string, () => unknown]> = [
      ["CoreService/Ping", () => core.ping({ message: "ok" })],
      ["HashService/Sha256", () => hash.sha256({})],
      [
        "IdentityService/NormalizeSeedPhrase",
        () => identity.normalizeSeedPhrase({ seedPhrase: "abc" }),
      ],
      [
        "IdentityService/ValidateSeedPhrase",
        () => identity.validateSeedPhrase({ seedPhrase: "abc" }),
      ],
      [
        "IdentityService/UserIdentityBundleFingerprint",
        () => identity.userIdentityBundleFingerprint({}),
      ],
      [
        "UserDeviceStateService/ParseDevicePairingToken",
        () => deviceState.parseDevicePairingToken({ raw: "" }),
      ],
      [
        "ClientPersistenceService/ClassifyDatabaseErrorChain",
        () => persistence.classifyDatabaseErrorChain({}),
      ],
      [
        "ClientBackupService/ParseBackupFileHeader",
        () => backup.parseBackupFileHeader({ bytes: new Uint8Array(0) }),
      ],
      [
        "RuntimeViewModelService/ResolveAppHostProfile",
        () => runtime.resolveAppHostProfile({ variant: "app" }),
      ],
      [
        "RuntimeViewModelService/TransitionDeviceResetGate",
        () => runtime.transitionDeviceResetGate({}),
      ],
      [
        "RuntimeViewModelService/TransitionRootBootstrap",
        () => runtime.transitionRootBootstrap({}),
      ],
      [
        "RuntimeViewModelService/TransitionSeedRunner",
        () => runtime.transitionSeedRunner({}),
      ],
      [
        "RuntimeViewModelService/TransitionProvisionedPull",
        () => runtime.transitionProvisionedPull({}),
      ],
      [
        "RuntimeViewModelService/TransitionSystemBootstrap",
        () => runtime.transitionSystemBootstrap({}),
      ],
      [
        "RuntimeViewModelService/TransitionAppRuntime",
        () => runtime.transitionAppRuntime({}),
      ],
    ];

    for (const [route, invoke] of allowlistedCalls) {
      try {
        invoke();
      } catch (error) {
        expect(error, `${route} threw unexpected error`).toBeInstanceOf(
          TearleadsCoreError,
        );
        expect(
          (error as TearleadsCoreError).code,
          `${route} returned UNIMPLEMENTED`,
        ).not.toBe(ErrorCode.UNIMPLEMENTED);
      }
    }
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
      createClientSyncServiceClient(pageCoreTransport).classifySyncRefusal({
        refusalCode: "remotely_purged",
      }),
    );
    expectUnimplemented(() =>
      createViewModelServiceClient(pageCoreTransport).createViewModelSession({
        scopeKey: "test",
      }),
    );

    const hash = createHashServiceClient(pageCoreTransport);
    expectUnimplemented(() => hash.sha256StreamUpdate({}));
    expectUnimplemented(() => hash.sha256StreamFinalize({}));
    expectUnimplemented(() => hash.hmacSha256({}));

    const canonical = createCanonicalServiceClient(pageCoreTransport);
    expectUnimplemented(() => canonical.canonicalizeJson({ json: "{}" }));
    expectUnimplemented(() =>
      canonical.keyingDomainFrame({ domain: "tearleads.test.v1", json: "{}" }),
    );
    expectUnimplemented(() =>
      canonical.keyingDomainHash({ domain: "tearleads.test.v1", json: "{}" }),
    );
    expectUnimplemented(() =>
      canonical.parseArtifactSigner({ deviceName: "root" }),
    );
    expectUnimplemented(() =>
      canonical.deviceSignerName({
        deviceId: "d1",
        stateHash: "a".repeat(64),
      }),
    );

    expectUnimplemented(() =>
      createUserDeviceStateServiceClient(
        pageCoreTransport,
      ).formatDevicePairingToken({}),
    );

    const projector = createDocumentProjectorServiceClient(pageCoreTransport);
    for (const mode of [
      DocumentProjectionMode.SEARCH,
      DocumentProjectionMode.CALENDAR,
      DocumentProjectionMode.CONTACT,
    ]) {
      expectUnimplemented(() =>
        projector.projectDocument({ documentKind: "note", mode }),
      );
    }
    try {
      projector.projectDocument({
        documentKind: "note",
        mode: DocumentProjectionMode.UNSPECIFIED,
      });
      throw new Error("Expected INVALID_ARGUMENT for UNSPECIFIED mode");
    } catch (error) {
      expect(error).toBeInstanceOf(TearleadsCoreError);
      expect((error as TearleadsCoreError).code).toBe(
        ErrorCode.INVALID_ARGUMENT,
      );
    }
  });
});
