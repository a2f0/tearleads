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
import type { MiddlewareHandler } from "hono";
import { createMiddleware } from "hono/factory";
import type { SessionEnv } from "../../../src/middleware/session";
import { billingAuthHeader } from "../organizations/organizationBillingHistory";
import { registerAndAuthenticateWithOrganization } from "../registerUser";

interface RequestableApp {
  request(path: string, init?: RequestInit): Response | Promise<Response>;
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

export function createTestSessionAuthMiddleware(
  userId: string,
): MiddlewareHandler<SessionEnv> {
  return createMiddleware<SessionEnv>(async (c, next) => {
    c.set("session", {
      createdAt: 0,
      deviceId: null,
      fingerprint: "test-fingerprint",
      id: "test-session",
      ipAddresses: [],
      lastActiveAt: 0,
      lastActiveIp: null,
      twoFactorRequiredOrganizationIds: [],
      twoFactorVerified: false,
      userId,
    });
    return next();
  });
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

export async function withIsolatedEnv<T>(
  overrides: Readonly<Record<string, string | undefined>>,
  run: () => Promise<T>,
): Promise<T> {
  const isolator = createEnvIsolator(Object.keys(overrides));
  isolator.clear();
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) {
      process.env[key] = value;
    }
  }
  try {
    return await run();
  } finally {
    isolator.restore();
  }
}
