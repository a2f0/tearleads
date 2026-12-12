import { expect, test } from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  openUserDeviceDescriptor,
  type UserDeviceDescriptor,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import { LEGAL_TERMS_VERSION } from "@tearleads/validators/legalTerms";
import type { RegistrationRequest } from "@tearleads/validators/request";
import { execSqlClientFromExecSql } from "../../../test/helpers/data/execSqlClient";
import { respondToRegistration } from "../../../test/helpers/data/organizationProvisioningResponder";
import { loadUserDeviceEnrollment } from "../../data/trustedUserIdentity";
import {
  type RegisterIdentityInput,
  type RegistrationApi,
  registerIdentity,
} from "./registerIdentity";

const TRUST_DOMAIN = "https://api.example.test";

/** Registers with `deviceDescriptor`, returning what genesis sealed. */
async function registerWithDescriptor(
  name: string,
  deviceDescriptor: UserDeviceDescriptor,
): Promise<UserDeviceDescriptor> {
  const { close, execSql } = await createTestExecSql(name);
  const captured: {
    state: RegistrationRequest["initialUserDeviceState"] | null;
  } = { state: null };
  const apiClient: RegistrationApi = {
    async registerUser(...args) {
      captured.state = args[16];
      return respondToRegistration(args);
    },
  };
  try {
    const response = await registerIdentity({
      acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
      apiClient,
      containerId: crypto.randomUUID(),
      dbClient: execSqlClientFromExecSql(execSql),
      deviceDescriptor,
      encapsulationKeyPair: generateKemSeedAndKeyPair(),
      identityTrustDomain: TRUST_DOMAIN,
      pinLocalUserIdentity: async () => undefined,
      signingKeyPair: generateSigningSeedAndKeyPair(),
    });
    if (!response || !captured.state) {
      throw new Error("expected a registration");
    }
    const [device] = captured.state.link.state.devices;
    const enrollment = await loadUserDeviceEnrollment(execSql, {
      identityTrustDomain: TRUST_DOMAIN,
      userId: response.userId,
    });
    const [secret] =
      enrollment?.status === "enrolled" ? enrollment.keyEpochSecrets : [];
    if (!device?.encryptedDescriptor || !secret) {
      throw new Error("expected a sealed descriptor and its epoch secret");
    }
    return await openUserDeviceDescriptor({
      deviceId: device.deviceId,
      encryptedDescriptor: device.encryptedDescriptor,
      secret,
      userId: response.userId,
    });
  } finally {
    close();
  }
}

test("registration seals the install's descriptor into its genesis entry", async () => {
  expect(
    await registerWithDescriptor("registration-device-descriptor", {
      os: "Windows 11",
      platform: "web",
    }),
  ).toEqual({ os: "Windows 11", platform: "web" });
});

test("registration trims the descriptor as the session does", async () => {
  expect(
    await registerWithDescriptor("registration-device-descriptor-trim", {
      os: " macOS ",
      platform: "desktop",
    }),
  ).toEqual({ os: "macOS", platform: "desktop" });
  expect(
    await registerWithDescriptor("registration-device-descriptor-blank", {
      os: "   ",
      platform: "desktop",
    }),
  ).toEqual({ os: null, platform: "desktop" });
});

test("registration refuses a descriptor it cannot seal before generating anything", async () => {
  const untouched = new Proxy({} as RegisterIdentityInput, {
    get: (_target, key) => {
      if (key === "deviceDescriptor") {
        return { os: "mac\u202eOS", platform: "desktop" };
      }
      throw new Error(`input.${String(key)} was read`);
    },
  });
  const refused = registerIdentity(untouched);
  await expect(refused).rejects.toBeInstanceOf(RangeError);
  await expect(refused).rejects.toThrow(
    "without control or invisible formatting characters",
  );
});
