import { afterAll, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  buildRegistrationRequest,
  expectRegistrationRejected,
} from "../../../test/helpers/auth/registrationFixtures";
import { del } from "../../adapters/keyValueStore";

const fingerprints = new Set<string>();

afterAll(async () => {
  await Promise.all([...fingerprints].map((fingerprint) => del(fingerprint)));
});

test("POST /auth/register preserves principal policy authorization errors", async () => {
  const { body, fingerprint } = await buildRegistrationRequest();
  fingerprints.add(fingerprint);

  await expectRegistrationRejected(
    {
      ...body,
      initialOrganizationPolicy: {
        ...body.initialOrganizationPolicy,
        state: {
          ...body.initialOrganizationPolicy.state,
          signature: bytesToBase64(new Uint8Array(64)),
        },
      },
    },
    403,
    { error: "Invalid principal state signature" },
  );
});

test.each(["initialAdminGroup", "initialMemberGroup"] as const)(
  "POST /auth/register rejects legacy plaintext metadata for %s",
  async (groupField) => {
    const { body, fingerprint } = await buildRegistrationRequest();
    const group = body[groupField];
    fingerprints.add(fingerprint);
    await expectRegistrationRejected(
      {
        ...body,
        [groupField]: {
          ...group,
          initialGroupPolicy: {
            ...group.initialGroupPolicy,
            encryptedPayload: {
              ...group.initialGroupPolicy.encryptedPayload,
              ciphertext: bytesToBase64(
                new TextEncoder().encode(JSON.stringify({ name: "Other" })),
              ),
            },
          },
        },
      },
      400,
      { error: "Group metadata format is invalid" },
    );
  },
);
