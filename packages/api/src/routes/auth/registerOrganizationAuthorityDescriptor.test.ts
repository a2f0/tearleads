import { afterAll, test } from "bun:test";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  buildRegistrationRequest,
  expectRegistrationRejected,
} from "../../../test/helpers/auth/registrationFixtures";
import { del } from "../../adapters/keyValueStore";

let fingerprint: string | undefined;

afterAll(async () => {
  if (fingerprint) {
    await del(fingerprint);
  }
});

test("POST /auth/register rejects an authority descriptor for other reserved groups", async () => {
  const built = await buildRegistrationRequest();
  fingerprint = built.fingerprint;
  const { body } = built;
  const descriptor = JSON.parse(
    new TextDecoder().decode(
      base64ToBytes(body.initialOrganizationPolicy.encryptedPayload.ciphertext),
    ),
  ) as Record<string, unknown>;

  await expectRegistrationRejected(
    {
      ...body,
      initialOrganizationPolicy: {
        ...body.initialOrganizationPolicy,
        encryptedPayload: {
          ...body.initialOrganizationPolicy.encryptedPayload,
          ciphertext: bytesToBase64(
            new TextEncoder().encode(
              JSON.stringify({
                ...descriptor,
                adminGroupId: crypto.randomUUID(),
              }),
            ),
          ),
        },
      },
    },
    400,
    {
      error:
        "initialOrganizationPolicy authority descriptor must bind the reserved groups",
    },
  );
});

test("POST /auth/register rejects organization policies with container grants", async () => {
  const built = await buildRegistrationRequest();
  fingerprint = built.fingerprint;
  const { body } = built;

  await expectRegistrationRejected(
    {
      ...body,
      initialOrganizationPolicy: {
        ...body.initialOrganizationPolicy,
        grants: [
          {
            accessLevel: "admin",
            containerId: body.rootContainerId,
          },
        ],
      },
    },
    400,
    { error: "initialOrganizationPolicy cannot contain container grants" },
  );
});
