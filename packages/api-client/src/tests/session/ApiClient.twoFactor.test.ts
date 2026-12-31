import { expect } from "bun:test";
import { ML_DSA87_SIGNATURE_BYTES } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { HttpResponse, http } from "msw";
import {
  apiBaseUrl,
  server,
  testApiClient,
} from "../../../test/helpers/apiClientTestHarness";
import { ApiClient } from "../../ApiClient";

const organizationId = "11111111-1111-4111-8111-111111111111";
const userId = "22222222-2222-4222-8222-222222222222";
const sampleRootSignature = bytesToBase64(
  new Uint8Array(ML_DSA87_SIGNATURE_BYTES),
);
const sampleSetupChallenge = "d".repeat(64);

testApiClient(
  "two-factor management and roster requirement routes",
  async () => {
    const calls: string[] = [];
    const status = {
      enabled: false,
      recoveryCodesRemaining: 0,
      requiredByOrganizationIds: ["org-1"],
      sessionVerified: false,
    };
    server.use(
      http.get(`${apiBaseUrl}/auth/two-factor`, () => {
        calls.push("status");
        return HttpResponse.json(status);
      }),
      http.post(`${apiBaseUrl}/auth/two-factor/setup`, async ({ request }) => {
        const body = (await request.json()) as { rootSignature: string };
        calls.push(`setup:${body.rootSignature === sampleRootSignature}`);
        return HttpResponse.json({
          otpauthUri: "otpauth://totp/Tearleads:abc",
          secret: "JBSWY3DPEHPK3PXP",
          setupChallenge: sampleSetupChallenge,
        });
      }),
      http.post(`${apiBaseUrl}/auth/two-factor/enable`, async ({ request }) => {
        const body = (await request.json()) as {
          code: string;
          rememberDevice: boolean;
          rootSignature: string;
          setupChallenge: string;
        };
        calls.push(
          `enable:${body.code}:${body.rememberDevice}:${body.rootSignature === sampleRootSignature}:${body.setupChallenge === sampleSetupChallenge}`,
        );
        return HttpResponse.json({
          enabled: true,
          recoveryCodes: ["aaaaa-bbbbb"],
        });
      }),
      http.put(
        `${apiBaseUrl}/organizations/${organizationId}/roster/${userId}/two-factor`,
        async ({ request }) => {
          calls.push(`roster:${JSON.stringify(await request.json())}`);
          return HttpResponse.json({ error: "Forbidden" }, { status: 403 });
        },
      ),
    );
    const client = new ApiClient(apiBaseUrl);

    expect(await client.getTwoFactorStatusResult()).toEqual({
      data: status,
      ok: true,
    });
    expect(
      await client.beginTwoFactorSetupResult({
        rootSignature: sampleRootSignature,
      }),
    ).toEqual({
      data: {
        otpauthUri: "otpauth://totp/Tearleads:abc",
        secret: "JBSWY3DPEHPK3PXP",
        setupChallenge: sampleSetupChallenge,
      },
      ok: true,
    });
    expect(
      await client.enableTwoFactorResult({
        code: "123456",
        rememberDevice: false,
        rootSignature: sampleRootSignature,
        setupChallenge: sampleSetupChallenge,
      }),
    ).toEqual({
      data: { enabled: true, recoveryCodes: ["aaaaa-bbbbb"] },
      ok: true,
    });
    const refused = await client.updateOrganizationRosterTwoFactorResult(
      organizationId,
      userId,
      { required: true },
    );
    expect(refused.ok).toBe(false);
    expect(calls).toEqual([
      "status",
      "setup:true",
      "enable:123456:false:true:true",
      'roster:{"required":true}',
    ]);
  },
);
