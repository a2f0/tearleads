import { expect, test } from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  openUserDeviceDescriptor,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import { LEGAL_TERMS_VERSION } from "@tearleads/validators/legalTerms";
import type { RegistrationRequest } from "@tearleads/validators/request";
import { execSqlClientFromExecSql } from "../../../test/helpers/data/execSqlClient";
import { respondToRegistration } from "../../../test/helpers/data/organizationProvisioningResponder";
import { loadUserDeviceEnrollment } from "../../data/trustedUserIdentity";
import { type RegistrationApi, registerIdentity } from "./registerIdentity";

const TRUST_DOMAIN = "https://api.example.test";

test("registration seals the install's descriptor into its genesis entry", async () => {
  const { close, execSql } = await createTestExecSql(
    "registration-device-descriptor",
  );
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
      deviceDescriptor: { os: "Windows 11", platform: "web" },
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
    expect(
      await openUserDeviceDescriptor({
        deviceId: device.deviceId,
        encryptedDescriptor: device.encryptedDescriptor,
        secret,
        userId: response.userId,
      }),
    ).toEqual({ os: "Windows 11", platform: "web" });
  } finally {
    close();
  }
});
