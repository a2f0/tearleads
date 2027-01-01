import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizations } from "@tearleads/api-shared/schema";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import type { RegistrationRequest } from "@tearleads/validators/request";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { routeApp } from "../../../src/routeApp";
import { createRegistrationRequestBody, submitRegistration } from "../api";

type RegistrationRequestOptions = Parameters<
  typeof createRegistrationRequestBody
>[3];

export interface GeneratedRegistrationKeys {
  readonly fingerprint: string;
  readonly publicKey: Uint8Array;
  readonly signingPrivateKey: Uint8Array;
  readonly signingPublicKey: Uint8Array;
}

async function generateRegistrationKeys(): Promise<GeneratedRegistrationKeys> {
  const { signingPrivateKey, signingPublicKey } =
    generateSigningSeedAndKeyPair();
  const { publicKey } = generateKemSeedAndKeyPair();
  const fingerprint = await toFingerprint(signingPublicKey);
  return { fingerprint, publicKey, signingPrivateKey, signingPublicKey };
}

export async function buildRegistrationRequest(
  options?: RegistrationRequestOptions,
): Promise<GeneratedRegistrationKeys & { readonly body: RegistrationRequest }> {
  const keys = await generateRegistrationKeys();
  const body = await createRegistrationRequestBody(
    keys.signingPublicKey,
    keys.signingPrivateKey,
    keys.publicKey,
    options,
  );
  return { ...keys, body };
}

export async function postRegistration(body: unknown): Promise<Response> {
  return routeApp.request("/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function registerFreshKeys() {
  const keys = await generateRegistrationKeys();
  const response = await submitRegistration(
    keys.signingPublicKey,
    keys.signingPrivateKey,
    keys.publicKey,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const body = await response.json();
  return { ...keys, body };
}

export async function expectRegistrationRejected(
  body: unknown,
  status: number,
  expectedBody: unknown,
): Promise<void> {
  const response = await postRegistration(body);
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual(expectedBody);
}

export async function loadRegisteredOrganization(organizationId: string) {
  const [organization] = await db
    .select()
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  invariant(organization, "expected organization row");
  return organization;
}
