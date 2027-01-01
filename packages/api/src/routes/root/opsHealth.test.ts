import { beforeAll, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { rootAuditEvents } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { RootOpsHealthReportResponseSchema } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import {
  createAuditStoreUnavailableApp,
  grantTestRootAccess,
} from "../../../test/helpers/auth/rootOperator";
import { authenticate } from "../../../test/helpers/authenticate";
import { registerUser } from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";

const root = createTestUser();
const member = createTestUser();
const PATH = "/root/reports/ops-health";
const ACTION = "root.reports.opsHealth.get";

function request(token: string | null, app = routeApp) {
  return Promise.resolve(
    app.request(PATH, {
      headers: token === null ? {} : { Authorization: `Bearer ${token}` },
    }),
  );
}

async function auditCount(actorUserId: string): Promise<number> {
  const rows = await db
    .select({ id: rootAuditEvents.id })
    .from(rootAuditEvents)
    .where(
      and(
        eq(rootAuditEvents.action, ACTION),
        eq(rootAuditEvents.actorUserId, actorUserId),
      ),
    );
  return rows.length;
}

beforeAll(async () => {
  await registerUser(root);
  await registerUser(member);
  await authenticate(root);
  await authenticate(member);
  await grantTestRootAccess(root);
});

test("the ops-health report needs a session", async () => {
  expect((await request(null)).status).toBe(401);
});

test("a non-root session is refused and records nothing", async () => {
  const response = await request(member.token);
  expect(response.status).toBe(403);
  expect(await auditCount(member.userId)).toBe(0);
});

test("a root session gets the report, and the request is audited", async () => {
  const before = await auditCount(root.userId);
  const response = await request(root.token);
  expect(response.status).toBe(200);
  expect(
    RootOpsHealthReportResponseSchema.safeParse(await response.json()).success,
  ).toBe(true);
  expect(await auditCount(root.userId)).toBe(before + 1);
});

test("the report is not served when its audit event cannot be written", async () => {
  let reportRead = false;
  const app = createAuditStoreUnavailableApp({
    onTransaction: () => {
      reportRead = true;
    },
  });

  expect((await request(root.token, app)).status).toBe(500);
  expect(reportRead).toBe(false);
});
