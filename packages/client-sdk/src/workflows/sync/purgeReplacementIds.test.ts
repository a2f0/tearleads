import { expect, test } from "bun:test";
import {
  derivePurgeReplacementContainerId,
  derivePurgeReplacementDocumentId,
} from "./purgeReplacementIds";

const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

test("purge replacement ids are deterministic across owner devices, domain-separated, and fail closed on empty secrets", async () => {
  const organizationId = crypto.randomUUID();
  const otherOrganizationId = crypto.randomUUID();
  const previousId = crypto.randomUUID();
  const secretA = new Uint8Array(32).fill(1);
  const secretB = new Uint8Array(32).fill(2);

  await expect(
    derivePurgeReplacementContainerId({
      organizationId,
      previousId,
      secret: new Uint8Array(0),
    }),
  ).rejects.toThrow("non-empty secret");
  await expect(
    derivePurgeReplacementDocumentId({
      organizationId,
      previousId,
      secret: new Uint8Array(0),
    }),
  ).rejects.toThrow("non-empty secret");

  const containerA1 = await derivePurgeReplacementContainerId({
    organizationId,
    previousId,
    secret: secretA,
  });
  const containerA2 = await derivePurgeReplacementContainerId({
    organizationId,
    previousId,
    secret: secretA,
  });
  const containerB = await derivePurgeReplacementContainerId({
    organizationId,
    previousId,
    secret: secretB,
  });
  const containerOtherOrg = await derivePurgeReplacementContainerId({
    organizationId: otherOrganizationId,
    previousId,
    secret: secretA,
  });
  const documentA = await derivePurgeReplacementDocumentId({
    organizationId,
    previousId,
    secret: secretA,
  });

  expect(containerA1).toMatch(UUID_V4_PATTERN);
  expect(documentA).toMatch(UUID_V4_PATTERN);
  expect(containerA1).toBe(containerA2);
  expect(containerA1).not.toBe(previousId);
  expect(documentA).not.toBe(previousId);
  expect(containerA1).not.toBe(documentA);
  expect(containerA1).not.toBe(containerB);
  expect(containerA1).not.toBe(containerOtherOrg);

  // Known-answer vectors pin HKDF salt, domain separation, and length-prefix framing.
  const katSecret = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
  const katOrg = "11111111-1111-4111-8111-111111111111";
  const katPrev = "22222222-2222-4222-8222-222222222222";
  expect(
    await derivePurgeReplacementContainerId({
      organizationId: katOrg,
      previousId: katPrev,
      secret: katSecret,
    }),
  ).toBe("a9461b12-c486-463f-ad52-a266a72a5b12");
  expect(
    await derivePurgeReplacementDocumentId({
      organizationId: katOrg,
      previousId: katPrev,
      secret: katSecret,
    }),
  ).toBe("e95539bd-8690-4c1b-8b00-b32dd868e61a");
});
