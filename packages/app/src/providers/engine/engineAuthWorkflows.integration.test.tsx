import { expect, test } from "bun:test";
import {
  LegalTermsOutdatedError,
  TwoFactorLoginError,
} from "@tearleads/client-sdk";
import {
  approveEngineDevicePairing,
  beginEngineTwoFactorSetup,
  cancelEngineDevicePairing,
  disableEngineTwoFactor,
  enableEngineTwoFactor,
  finishEngineDevicePairing,
  getEngineTwoFactorStatus,
  inspectEngineDevicePairing,
  listEngineDevices,
  listEngineSessions,
  loginViaEngine,
  logoutRemoteViaEngine,
  pollEngineDevicePairing,
  readRecordField,
  recoverEngineWithSeedPhrase,
  regenerateEngineTwoFactorRecoveryCodes,
  registerViaEngine,
  removeEngineDevice,
  renameEngineDevice,
  revokeEngineSession,
  startEngineDevicePairing,
  updateEngineDeviceDescriptor,
} from "@tearleads/client-sdk/engine-workflows";
import { createIdentitySeedPhrase } from "@tearleads/crypto";
import {
  createTestTearleads,
  createWorkflowTransportHarness,
  makeBaseSyncStatus,
  makeDeviceEnrollmentFixture,
  makeInspectPairingDataFixture,
} from "../../../test/helpers/engineIntegrationHarness";
import { testEngineIdentityKeys } from "../../../test/helpers/testEngineIdentityKeys";

test("loginViaEngine, logoutRemoteViaEngine, and registerViaEngine handle busy retries, claim tokens, enrolled devices, and auth errors", async () => {
  const tearleads = await createTestTearleads();
  let enrolledStatus: "enrolled" | "none" = "none";
  let nextRegisterOutcome = "registered";
  let nextLoginTwoFactorError = false;
  const seenLoginInputs: Array<Readonly<Record<string, unknown>>> = [];

  const harness = createWorkflowTransportHarness({
    busyCount: 1,
    onCommand: (command) => {
      if (command.method === "getDeviceEnrollment") {
        return {
          enrollment:
            enrolledStatus === "enrolled"
              ? makeDeviceEnrollmentFixture({
                  deviceId: "dev-1",
                  identityTrustDomain: command.identityTrustDomain,
                  status: "enrolled",
                  userId: command.userId,
                })
              : null,
          kind: "deviceEnrollment",
        };
      }
      if (command.method === "setIdentityAccountBinding") {
        return {
          binding: {
            bundleFingerprint: "bundle-fp",
            encapsulationKeyFingerprint: "enc-fp",
            firstSeenAt: "2026-01-01T00:00:00Z",
            identityTrustDomain: command.input.identityTrustDomain,
            provenance: "self",
            signingKeyFingerprint: "sig-fp",
            userId: command.input.userId,
          },
          kind: "identityAccountBinding",
        };
      }
      if (command.method === "getBoundUserId") {
        return { kind: "boundUserId", userId: null };
      }
      return { kind: "syncStatus", status: makeBaseSyncStatus() };
    },
    onWorkflow: (_kind, operation, input) => {
      if (operation === "register") {
        if (nextRegisterOutcome === "legal_terms_outdated") {
          return {
            data: {
              acceptedVersion: "2026-02",
              outcome: "legal_terms_outdated",
            },
            ok: true,
          };
        }
        return {
          data: {
            loginChallenge: "chal-hex-1",
            organizationId: "org-reg-1",
            outcome: "registered",
            rootContainerId: "root-reg-1",
            userId: "user-reg-1",
          },
          ok: true,
        };
      }
      if (operation === "login") {
        seenLoginInputs.push(input);
        if (nextLoginTwoFactorError) {
          return {
            error: "2FA required",
            errorCode: "two_factor_required",
            ok: false,
            status: 403,
          };
        }
        return {
          data: {
            isRoot: false,
            organizationId: "org-reg-1",
            rootContainerId: "root-reg-1",
            userId: "user-reg-1",
          },
          ok: true,
          sensitiveData: {
            token: "claimed-secret-jwt",
            twoFactorDeviceToken: "claimed-2fa-dev-token",
          },
        };
      }
      if (operation === "logout") {
        return { data: { revoked: true }, ok: true };
      }
      return { data: {}, ok: true };
    },
  });

  try {
    const reg = await registerViaEngine(
      harness.client,
      tearleads,
      "https://api.example.test",
      {
        acceptedLegalTermsVersion: "2026-01",
        deviceDescriptor: { os: "macOS", platform: "web" },
      },
    );
    expect(reg).toEqual({ challenge: "chal-hex-1" });
    expect(tearleads.session.userId).toBe("user-reg-1");

    const loggedIn = await loginViaEngine(
      harness.client,
      tearleads,
      "https://api.example.test",
      { challengeHex: "chal-hex-1" },
    );
    expect(loggedIn).toBe(true);
    expect(tearleads.session.authToken).toBe("claimed-secret-jwt");
    expect(tearleads.session.snapshot.twoFactorDeviceToken).toBe(
      "claimed-2fa-dev-token",
    );
    expect(
      seenLoginInputs[0]
        ? readRecordField(seenLoginInputs[0], "useEnrolledDeviceKey")
        : undefined,
    ).toBe(false);

    // Enrolled device key path (#3947).
    enrolledStatus = "enrolled";
    expect(
      await loginViaEngine(
        harness.client,
        tearleads,
        "https://api.example.test",
      ),
    ).toBe(true);
    expect(
      seenLoginInputs[1]
        ? readRecordField(seenLoginInputs[1], "useEnrolledDeviceKey")
        : undefined,
    ).toBe(true);

    // TwoFactorLoginError translation.
    nextLoginTwoFactorError = true;
    await expect(
      loginViaEngine(harness.client, tearleads, "https://api.example.test"),
    ).rejects.toBeInstanceOf(TwoFactorLoginError);

    // LegalTermsOutdatedError translation.
    nextRegisterOutcome = "legal_terms_outdated";
    await expect(
      registerViaEngine(harness.client, tearleads, "https://api.example.test", {
        acceptedLegalTermsVersion: "2025-01",
        deviceDescriptor: { os: null, platform: "web" },
      }),
    ).rejects.toBeInstanceOf(LegalTermsOutdatedError);

    // Logout clears session and invokes paired-device wipe hook (#3952).
    let afterLogoutRan = false;
    const remoteOk = await logoutRemoteViaEngine(
      harness.client,
      tearleads,
      async () => {
        afterLogoutRan = true;
      },
    );
    expect(remoteOk).toBe(true);
    expect(afterLogoutRan).toBe(true);
    expect(tearleads.session.isAuthenticated).toBe(false);
  } finally {
    await harness.client.close();
    tearleads.dispose();
  }
});

test("device pairing, seed recovery, device management, 2FA, and sessions route through remoteAuthWorkflow", async () => {
  const tearleads = await createTestTearleads({
    authenticated: true,
    organizationId: "org-1",
    userId: "user-1",
  });
  const seedPhrase = createIdentitySeedPhrase();
  const rootIdentity = await testEngineIdentityKeys.derivePublic(seedPhrase);
  const expectedRoots: unknown[] = [];
  const harness = createWorkflowTransportHarness({
    onWorkflow: (_kind, operation, input) => {
      switch (operation) {
        case "startDevicePairing":
          return {
            data: {
              expiresAt: "2026-12-31T00:00:00Z",
              pairingId: "pair-1",
              sasCode: "123456",
            },
            ok: true,
            sensitiveData: { pairingToken: "secret-pair-token" },
          };
        case "pollDevicePairingStatus":
          return {
            data: {
              rootSigningKeyFingerprint: "fp-root",
              status: "approved",
              userId: "user-1",
            },
            ok: true,
          };
        case "inspectDevicePairing":
          return {
            data: makeInspectPairingDataFixture({ commitmentHex: "abcd" }),
            ok: true,
          };
        case "approveDevicePairing":
          return { data: { deviceId: "dev-new" }, ok: true };
        case "finishDevicePairing":
          return {
            data: { deviceId: "dev-new", userId: "user-1" },
            ok: true,
            sensitiveData: { token: "paired-jwt" },
          };
        case "recoverWithSeedPhrase":
          expectedRoots.push(readRecordField(input, "expectedRootFingerprint"));
          return {
            data: {
              deviceId: "dev-rec",
              removedDeviceCount: 2,
              rootSigningKeyFingerprint: rootIdentity.signingFingerprint,
              status: "recovered",
              userId: "user-1",
            },
            ok: true,
            sensitiveData: { token: "recovered-jwt" },
          };
        case "listDevices":
          return {
            data: {
              devices: [
                {
                  addedAt: "2026-01-01T00:00:00Z",
                  descriptor: { os: "macOS", platform: "desktop" },
                  deviceId: "dev-1",
                  isCurrentDevice: true,
                  label: "MacBook",
                },
              ],
            },
            ok: true,
          };
        case "removeDevice":
          return { data: { removedCurrentDevice: false }, ok: true };
        case "twoFactorStatus":
        case "twoFactorDisable":
          return {
            data: {
              enabled: operation === "twoFactorStatus",
              recoveryCodesRemaining: 4,
              requiredByOrganizationIds: ["org-1"],
              sessionVerified: true,
            },
            ok: true,
          };
        case "twoFactorSetup":
          return {
            data: { setupChallenge: "setup-chal" },
            ok: true,
            sensitiveData: {
              otpauthUri: "otpauth://totp/tearleads",
              secret: "BASE32SECRET",
            },
          };
        case "twoFactorEnable":
          return {
            data: {},
            ok: true,
            sensitiveData: {
              deviceToken: "tf-dev-tok",
              recoveryCodes: ["CODE-1", "CODE-2"],
            },
          };
        case "twoFactorRegenerateRecoveryCodes":
          return {
            data: {},
            ok: true,
            sensitiveData: { recoveryCodes: ["NEW-1"] },
          };
        case "listSessions":
          return {
            data: {
              sessions: [
                {
                  createdAt: "2026-01-01T00:00:00Z",
                  deviceId: "dev-1",
                  id: "sess-1",
                  ipAddresses: ["127.0.0.1"],
                  isCurrent: true,
                  lastActiveAt: "2026-01-02T00:00:00Z",
                  lastActiveIp: "127.0.0.1",
                  signingKeyFingerprint: "fp-1",
                },
              ],
            },
            ok: true,
          };
        case "revokeSession":
          return { data: { revoked: true }, ok: true };
        default:
          return { data: {}, ok: true };
      }
    },
  });

  try {
    const started = await startEngineDevicePairing(harness.client, {
      os: "iOS",
      platform: "ios",
    });
    expect(started.status).toBe("started");
    if (started.status === "started") {
      expect(started.pairing.token).toBe("secret-pair-token");
    }

    expect(await pollEngineDevicePairing(harness.client, "pair-1")).toEqual({
      signingFingerprint: "fp-root",
      status: "approved",
      userId: "user-1",
    });

    const inspected = await inspectEngineDevicePairing(
      harness.client,
      "secret-pair-token",
    );
    expect(inspected.status).toBe("ready");
    if (inspected.status === "ready") {
      expect(
        await approveEngineDevicePairing(
          harness.client,
          tearleads,
          inspected.candidate,
          { label: "Phone" },
        ),
      ).toEqual({ deviceId: "dev-new", status: "approved" });
    }

    const activeFingerprint = tearleads.identity.signingFingerprint ?? "";
    const finished = await finishEngineDevicePairing(
      harness.client,
      tearleads,
      "pair-1",
      activeFingerprint,
    );
    expect(finished).toEqual({
      deviceId: "dev-new",
      signingFingerprint: activeFingerprint,
      status: "paired",
      userId: "user-1",
    });
    await cancelEngineDevicePairing(harness.client, "pair-1");

    const devices = await listEngineDevices(harness.client, tearleads);
    expect(devices).toHaveLength(1);
    expect(devices[0]?.isThisInstall).toBe(true);
    expect(
      await renameEngineDevice(harness.client, tearleads, "dev-1", "Renamed"),
    ).toEqual({ label: "Renamed", status: "renamed" });
    expect(
      await updateEngineDeviceDescriptor(harness.client, tearleads, "dev-1", {
        os: "macOS",
        platform: "desktop",
      }),
    ).toEqual({
      descriptor: { os: "macOS", platform: "desktop" },
      status: "updated",
    });
    expect(
      await removeEngineDevice(harness.client, tearleads, "dev-2"),
    ).toEqual({
      personalOrgRotated: false,
      status: "removed",
      thisInstall: false,
    });

    expect((await getEngineTwoFactorStatus(harness.client)).enabled).toBe(true);
    const setup = await beginEngineTwoFactorSetup(harness.client, tearleads);
    expect(setup.setup.secret).toBe("BASE32SECRET");
    const codes = await enableEngineTwoFactor(harness.client, tearleads, {
      code: "123456",
      rememberDevice: true,
      setupChallenge: setup.setupChallenge,
    });
    expect(codes).toEqual(["CODE-1", "CODE-2"]);
    expect(tearleads.session.snapshot.twoFactorDeviceToken).toBe("tf-dev-tok");
    expect(
      await regenerateEngineTwoFactorRecoveryCodes(harness.client, {
        code: "123456",
        method: "totp",
      }),
    ).toEqual(["NEW-1"]);
    expect(
      (
        await disableEngineTwoFactor(harness.client, {
          code: "123456",
          method: "totp",
        })
      ).enabled,
    ).toBe(false);

    const sessions = await listEngineSessions(harness.client);
    expect(sessions.map((s) => s.id)).toEqual(["sess-1"]);
    expect(await revokeEngineSession(harness.client, "sess-1")).toBe(true);

    // The engine recovered another account than the page asked for.
    const other = await testEngineIdentityKeys.derivePublic(
      createIdentitySeedPhrase(),
    );
    const refused = await recoverEngineWithSeedPhrase(
      harness.client,
      tearleads,
      { rootIdentity: other, seedPhrase },
    );
    expect(refused.status).toBe("unavailable");
    expect(tearleads.identity.signingFingerprint).toBe(activeFingerprint);
    expect(tearleads.session.authToken).toBe("paired-jwt");

    // The page holds the private keys of the account until the engine has it.
    await tearleads.identity.importSeedPhrase(seedPhrase);
    const recovered = await recoverEngineWithSeedPhrase(
      harness.client,
      tearleads,
      { rootIdentity, seedPhrase },
      { removeOtherDevices: true },
    );
    expect(tearleads.identity.rootIdentity).toEqual(rootIdentity);
    expect(tearleads.identity.signingKeyPair).toBeNull();
    expect(tearleads.identity.encapsulationKeyPair).toBeNull();
    expect(expectedRoots).toEqual([
      other.signingFingerprint,
      rootIdentity.signingFingerprint,
    ]);
    expect(recovered).toEqual({
      deviceId: "dev-rec",
      removedDeviceCount: 2,
      signingFingerprint: rootIdentity.signingFingerprint,
      status: "recovered",
      userId: "user-1",
    });
  } finally {
    await harness.client.close();
    tearleads.dispose();
  }
});
