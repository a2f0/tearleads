import { describe, expect, test } from "bun:test";
import { hasValidWorkflowMethodPayload } from "./coLocatedRustEngineWorkflowValidators";
import { validateLifecycleOrSyncPayload } from "./coLocatedRustWorkerValidators";

function makeValidOpenIdentityPayload(
  overrides?: Partial<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    keyPairs: {
      encapsulationPublicKey: new Uint8Array([1, 2, 3]),
      encapsulationSecretKey: new Uint8Array([4, 5, 6]),
      signingPublicKey: new Uint8Array([7, 8, 9]),
      signingSecretKey: new Uint8Array([10, 11, 12]),
      ...overrides,
    },
    method: "openIdentity",
  };
}

describe("coLocatedRustEngineWorkflowValidators openIdentity and closeIdentity", () => {
  test("accepts bounded Uint8Array key pairs and closeIdentity", () => {
    expect(
      hasValidWorkflowMethodPayload(
        makeValidOpenIdentityPayload(),
        "openIdentity",
      ),
    ).toBe(true);
    expect(
      hasValidWorkflowMethodPayload(
        makeValidOpenIdentityPayload({
          signingSecretKey: new Uint8Array(8 * 1024),
        }),
        "openIdentity",
      ),
    ).toBe(true);
    expect(
      hasValidWorkflowMethodPayload(
        { method: "closeIdentity" },
        "closeIdentity",
      ),
    ).toBe(true);
  });

  test("rejects missing, empty, oversized, and non-Uint8Array key fields", () => {
    const keyFields = [
      "signingPublicKey",
      "signingSecretKey",
      "encapsulationPublicKey",
      "encapsulationSecretKey",
    ] as const;

    expect(
      hasValidWorkflowMethodPayload({ method: "openIdentity" }, "openIdentity"),
    ).toBe(false);
    expect(
      hasValidWorkflowMethodPayload(
        { keyPairs: null, method: "openIdentity" },
        "openIdentity",
      ),
    ).toBe(false);

    for (const field of keyFields) {
      for (const invalidValue of [
        undefined,
        null,
        "base64-not-bytes",
        [1, 2, 3],
        new Uint8Array(0),
        new Uint8Array(8 * 1024 + 1),
      ]) {
        expect(
          hasValidWorkflowMethodPayload(
            makeValidOpenIdentityPayload({ [field]: invalidValue }),
            "openIdentity",
          ),
        ).toBe(false);
      }
    }
  });
});

describe("validateLifecycleOrSyncPayload syncInstallCredentials open root identity", () => {
  test("accepts open-root author and callerKeys with fingerprint and rejects missing or conflicting fields", () => {
    const validOpenRoot = {
      credentials: {
        author: {
          organizationId: "org-1",
          rootSigningKeyFingerprint: "fp-root",
          signerDeviceId: "signing-key:fp-root",
          signerUserId: "user-1",
          useOpenRootIdentity: true,
        },
        callerKeys: {
          rootSigningKeyFingerprint: "fp-root",
          useOpenRootIdentity: true,
        },
      },
      method: "syncInstallCredentials",
    };
    expect(
      validateLifecycleOrSyncPayload(validOpenRoot, "syncInstallCredentials"),
    ).toBe(true);

    // Enrolled author + open-root callerKeys is valid for v1 enrolled installs.
    expect(
      validateLifecycleOrSyncPayload(
        {
          credentials: {
            author: {
              organizationId: "org-1",
              signerDeviceId: "dev-1",
              signerUserId: "user-1",
              useEnrolledDeviceSigner: true,
            },
            callerKeys: {
              rootSigningKeyFingerprint: "fp-root",
              useOpenRootIdentity: true,
            },
          },
          method: "syncInstallCredentials",
        },
        "syncInstallCredentials",
      ),
    ).toBe(true);

    const invalidPayloads: Record<string, unknown>[] = [
      // Missing rootSigningKeyFingerprint on open-root author.
      {
        credentials: {
          author: {
            organizationId: "org-1",
            signerDeviceId: "signing-key:fp-root",
            signerUserId: "user-1",
            useOpenRootIdentity: true,
          },
        },
        method: "syncInstallCredentials",
      },
      // Conflicting enrolled + open-root flags.
      {
        credentials: {
          author: {
            organizationId: "org-1",
            rootSigningKeyFingerprint: "fp-root",
            signerDeviceId: "dev-1",
            signerUserId: "user-1",
            useEnrolledDeviceSigner: true,
            useOpenRootIdentity: true,
          },
        },
        method: "syncInstallCredentials",
      },
      // Conflicting secret key alongside useOpenRootIdentity.
      {
        credentials: {
          author: {
            organizationId: "org-1",
            rootSigningKeyFingerprint: "fp-root",
            signerDeviceId: "signing-key:fp-root",
            signerSecretKeyBase64: "AAAA",
            signerUserId: "user-1",
            useOpenRootIdentity: true,
          },
        },
        method: "syncInstallCredentials",
      },
      // Missing rootSigningKeyFingerprint on open-root callerKeys.
      {
        credentials: {
          author: {
            organizationId: "org-1",
            signerDeviceId: "dev-1",
            signerUserId: "user-1",
            useEnrolledDeviceSigner: true,
          },
          callerKeys: {
            useOpenRootIdentity: true,
          },
        },
        method: "syncInstallCredentials",
      },
    ];
    for (const payload of invalidPayloads) {
      expect(
        validateLifecycleOrSyncPayload(payload, "syncInstallCredentials"),
      ).toBe(false);
    }
  });

  test("validates optional non-empty transparencyTrustManifestJson on syncStart", () => {
    const baseConfig = {
      apiOrigin: "https://api.example.test",
      appKind: "documents",
      deviceId: "dev-1",
      userId: "user-1",
    };
    expect(
      validateLifecycleOrSyncPayload(
        { config: baseConfig, method: "syncStart" },
        "syncStart",
      ),
    ).toBe(true);
    expect(
      validateLifecycleOrSyncPayload(
        {
          config: {
            ...baseConfig,
            transparencyTrustManifestJson: '{"version":1,"tier":"local"}',
          },
          method: "syncStart",
        },
        "syncStart",
      ),
    ).toBe(true);
    for (const invalid of ["", null, 42, { version: 1 }]) {
      expect(
        validateLifecycleOrSyncPayload(
          {
            config: {
              ...baseConfig,
              transparencyTrustManifestJson: invalid,
            },
            method: "syncStart",
          },
          "syncStart",
        ),
      ).toBe(false);
    }
  });
});

describe("coLocatedRustEngineWorkflowValidators provenance operations", () => {
  test("accepts valid verifyProvenanceBundle and exportDocumentProvenance payloads", () => {
    expect(
      hasValidWorkflowMethodPayload(
        {
          method: "verifyProvenanceBundle",
          params: {
            allowExpiredFreshness: true,
            bundleJson: '{"schemaVersion":"tearleads.provenance-bundle.v1"}',
            nowUnixSeconds: 1_750_000_000,
            trustManifestJson: '{"schemaVersion":1}',
          },
        },
        "verifyProvenanceBundle",
      ),
    ).toBe(true);
    expect(
      hasValidWorkflowMethodPayload(
        {
          input: {
            documentId: "doc-1",
            operation: "exportDocumentProvenance",
          },
          method: "remoteContainerMutation",
        },
        "remoteContainerMutation",
      ),
    ).toBe(true);
  });

  test("rejects malformed verifyProvenanceBundle payloads", () => {
    for (const bad of [
      { method: "verifyProvenanceBundle" },
      { method: "verifyProvenanceBundle", params: { bundleJson: "" } },
      {
        method: "verifyProvenanceBundle",
        params: { bundleJson: "{}", nowUnixSeconds: -1 },
      },
      {
        method: "verifyProvenanceBundle",
        params: { allowExpiredFreshness: "yes", bundleJson: "{}" },
      },
      {
        method: "verifyProvenanceBundle",
        params: { bundleJson: "{}", trustManifestJson: 42 },
      },
    ]) {
      expect(hasValidWorkflowMethodPayload(bad, "verifyProvenanceBundle")).toBe(
        false,
      );
    }
  });
});
