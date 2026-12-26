import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizationBilling } from "@tearleads/api-shared/schema";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import {
  isOrganizationBillingHistoryResponse,
  isOrganizationBillingResponse,
  type OrganizationBillingHistoryResponse,
  type OrganizationBillingResponse,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { registerAndAuthenticateWithOrganization } from "../registerUser";

interface RequestableApp {
  request(path: string, init?: RequestInit): Response | Promise<Response>;
}

function billingAuthHeader(user: TestUser): { Authorization: string } {
  return { Authorization: `Bearer ${user.token}` };
}

export async function registerBillingOrg(): Promise<{
  readonly organizationId: string;
  readonly user: TestUser;
}> {
  const user = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(user);
  return { organizationId, user };
}

export function updateOrganizationBillingRow(
  organizationId: string,
  values: Partial<typeof organizationBilling.$inferInsert>,
) {
  return db
    .update(organizationBilling)
    .set(values)
    .where(eq(organizationBilling.organizationId, organizationId));
}

export function requestBillingRoute(
  app: RequestableApp,
  path: string,
  options: {
    readonly body?: unknown;
    readonly headers?: Record<string, string>;
    readonly method?: string;
    readonly user?: TestUser;
  } = {},
) {
  const headers: Record<string, string> = {
    ...(options.user ? billingAuthHeader(options.user) : {}),
    ...(options.body !== undefined
      ? { "Content-Type": "application/json" }
      : {}),
    ...options.headers,
  };
  return app.request(path, {
    ...(options.body !== undefined
      ? { body: JSON.stringify(options.body) }
      : {}),
    headers,
    ...(options.method ? { method: options.method } : {}),
  });
}

export async function expectOkBillingSnapshot(
  response: Response,
): Promise<OrganizationBillingResponse> {
  expect(response.status).toBe(200);
  const body = await response.json();
  if (!isOrganizationBillingResponse(body)) {
    throw new Error("expected billing response");
  }
  return body;
}

export async function expectOkBillingHistory(
  response: Response,
): Promise<OrganizationBillingHistoryResponse> {
  expect(response.status).toBe(200);
  const body = await response.json();
  if (!isOrganizationBillingHistoryResponse(body)) {
    throw new Error("expected billing history response");
  }
  return body;
}

export function createEnvIsolator(keys: readonly string[]) {
  const saved = new Map<string, string | undefined>();
  return {
    clear(): void {
      for (const key of keys) {
        saved.set(key, process.env[key]);
        delete process.env[key];
      }
    },
    restore(): void {
      for (const key of keys) {
        const value = saved.get(key);
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    },
    unsetAll(): void {
      for (const key of keys) {
        delete process.env[key];
      }
    },
  };
}
